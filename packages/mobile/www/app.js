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
  // 归档会话不进「最近」：列表只吃 S.sessions，归档的单独放这里给「已归档」页
  archived: [],
  // 我名下还在生效的分享链接（分享记录页）
  shares: [],
  // 我名下的定时任务、本人安装的插件与技能（抽屉里那两页）
  schedules: [],
  plugins: [],
  skills: [],
  connectors: [],
  plugTab: 'plugins',
  connTab: 'market',
  // 外部市场检索结果：按类别存放，安装复用既有链路（§269 起写的是搜索页的结果）
  market: { plugin: [], skill: [], connector: [], expert: [] },
  // 取数元信息（{ fetchedAt, cached, stale }）；stale 表示结果来自最近快照
  marketMeta: { plugin: null, skill: null, connector: null, expert: null },
  // §269 连接器「市场」页签自己那一批（不带关键词），与搜索页结果分开存
  connMarket: [],
  connMarketMeta: null,
  sessionId: null,
  sessionTitle: '',
  // §302 这一屏上次是因为"连不上"才空着的：网回来了要自己补上，不是等人点重试
  offlineMiss: '',
  streaming: false,
  remoteRunId: null,
  attachPending: false,
  runs: [],
  liveIds: new Set(),
  // 往上翻的分页游标：{ hasMore, nextBefore, loading, sessionId }
  older: { hasMore: false, nextBefore: null, loading: false, sessionId: null },
  pollTimer: 0,
  es: null,
  voice: null,
  listening: false,
  // 是否已设过 App 密码（/api/auth/me 的 passwordConfigured）；钉钉同步来的员工一开始是 false
  pwConfigured: false,
  // 输入法正在组词（拼音未上屏）。发送键据此提前点亮，回车据此判断"选字"而非"发送"
  ime: false,
  focus: null,
  // 待发送附件：{ id, name, size, type, previewUrl, uploading, workspaceFileId, relPath }
  attachments: [],
  // §295 通话里抓到的那一帧：只跟这一条消息走一趟，不进附件条、不进消息气泡
  liveFrame: null,
  // 模型目录（GET /api/chat/models）与「新会话还没落库时」的模型选择草稿
  catalog: null,
  draft: null,
  // 输入区那一排胶囊的当前值：在哪执行 / 归哪个项目 / 技能放开到哪一档
  caps: { target: 'chat', deviceId: '', projectId: '', projectName: '', projectOrigin: '', mode: 'craft' },
  // 新会话还没有 id 时，胶囊选择先记在草稿里，随首条消息一起下发
  capsDraft: null,
  devices: null,
  projects: { local: null, cloud: null },
  modes: {},
  // 会话列表是否在拉：抽屉「最近」靠它决定铺骨架还是铺真空会话
  sessionsLoading: false,
}

/* ══════════════════════════════ 基础工具 */

/** 开发预览身份：地址上带 ?as=<userId> 时，所有接口都带上它（服务端未开 devAuth 时会忽略） */
const DEV_AS = new URLSearchParams(location.search).get('as') || ''
/**
 * 服务端基地址。UI 现在打包在壳里，页面自身是本地文档（capacitor://localhost / file://），
 * 所有接口都必须拼上用户在门厅里填的那台服务，不能再靠相对路径。
 */
const API_BASE = (() => {
  let prev = ''
  try { prev = localStorage.getItem('eab.shell.base') || '' } catch { /* ignore */ }
  let base = new URLSearchParams(location.search).get('base') || ''
  if (base) {
    try { localStorage.setItem('eab.shell.base', base) } catch { /* ignore */ }
    // 换了服务端，上一台签的会话在那边不认，留着只会到处 401
    if (prev && prev !== base) {
      try {
        localStorage.removeItem('eab.shell.token')
        localStorage.removeItem('eab.shell.person')
      } catch { /* ignore */ }
    }
  } else {
    base = prev
  }
  return String(base).replace(/\/+$/, '')
})()
function withAs(path) {
  const url = /^https?:/i.test(path) ? path : API_BASE + path
  if (!DEV_AS) return url
  return url + (url.includes('?') ? '&' : '?') + 'as=' + encodeURIComponent(DEV_AS)
}

/* ─────────────── 身份：手机拿 Bearer，不依赖 Cookie ───────────────
   页面在本地（https://localhost），接口在用户的服务器上，跨源带不过 Cookie。
   一次接力登录换一份员工会话，存在本机，之后请求统一带 Authorization。 */

const TOKEN_KEY = 'eab.shell.token'
const PERSON_KEY = 'eab.shell.person'

/* B5（2026-12-17）：token 不再明文落盘。
   壳里 window.eabNative 提供 Keystore 背书的保险箱（密钥在 TEE 里，磁盘只有密文），
   页面只在内存里持有明文；浏览器里没有桥，照旧走 localStorage。
   写不过去也不硬来：写入失败就保留原文明文，宁可"降级但能用"，不能让用户登不进来。 */
const VAULT_KEY = 'token'
const VAULT_ON = (() => {
  try { return inShell() && typeof window.eabNative?.vaultGet === 'function' } catch { return false }
})()
const vault = {
  get(key) { try { return String(window.eabNative.vaultGet(key) || '') } catch { return '' } },
  set(key, value) { try { return window.eabNative.vaultSet(key, value) === true } catch { return false } },
  del(key) { try { return window.eabNative.vaultDelete(key) === true } catch { return false } },
}
let memToken = ''
if (VAULT_ON) {
  memToken = vault.get(VAULT_KEY)
  // 老包把 token 明文写在 WebView 的 localStorage 里：搬一次家，搬成功才删明文
  let legacy = ''
  try { legacy = localStorage.getItem(TOKEN_KEY) || '' } catch { /* ignore */ }
  if (legacy) {
    if (!memToken && vault.set(VAULT_KEY, legacy)) memToken = legacy
    if (memToken) { try { localStorage.removeItem(TOKEN_KEY) } catch { /* ignore */ } }
  }
}

function getToken() {
  if (VAULT_ON) return memToken
  try { return localStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
}
/** 记下"这份 token 是哪台服务签的、什么时候签的"：换服务或过期时能直接判断，
 *  不至于回到列表页才发现全是 401。时间与服务地址不是凭据，照旧放本地。 */
function setToken(value) {
  if (VAULT_ON) {
    memToken = String(value || '')
    if (memToken) vault.set(VAULT_KEY, memToken)
    else vault.del(VAULT_KEY)
  }
  try {
    if (value) {
      if (!VAULT_ON) localStorage.setItem(TOKEN_KEY, value)
      localStorage.setItem('eab.shell.tokenAt', String(Date.now()))
      localStorage.setItem('eab.shell.tokenBase', API_BASE)
    } else {
      localStorage.removeItem(TOKEN_KEY)
      localStorage.removeItem('eab.shell.tokenAt')
      localStorage.removeItem('eab.shell.tokenBase')
    }
  } catch { /* ignore */ }
}
/** 本地这份登录状态还算不算"这台服务的"：换过地址就当没有 */
function tokenMatchesServer() {
  const t = getToken()
  if (!t) return false
  let base = ''
  try { base = localStorage.getItem('eab.shell.tokenBase') || '' } catch { /* ignore */ }
  // 老版本没写这个键，认它；写了就必须和当前服务一致
  return !base || base === API_BASE
}
function getPerson() {
  try { return JSON.parse(localStorage.getItem(PERSON_KEY) || 'null') } catch { return null }
}
function setPerson(person) {
  try {
    person ? localStorage.setItem(PERSON_KEY, JSON.stringify(person)) : localStorage.removeItem(PERSON_KEY)
  } catch { /* ignore */ }
}

/* 界面偏好（抽屉展开、上次停在哪这类）：值不大，但用户明显在意"下次还是这样"。
   双保险——localStorage 供同步读取，壳里再往 Keystore 保险箱落一份：
   有些设备/系统会清 WebView 数据（或被安全软件顺带清掉），那时 localStorage 归零，
   但保险箱里的值还在，打开页面就能把偏好恢复回来。浏览器里没有桥，只走 localStorage。 */
const PREF_PREFIX = 'eab.pref.'
const prefMem = new Map()
function prefGet(key, fallback = '') {
  if (prefMem.has(key)) return prefMem.get(key)
  let value = ''
  try { value = localStorage.getItem(PREF_PREFIX + key) || '' } catch { /* 私密模式 */ }
  // 本地那份没了（被清过），从壳的保险箱捞回来并写回本地，下次照样是同步可读
  if (!value && VAULT_ON) {
    const saved = vault.get('pref:' + key)
    if (saved !== '') {
      value = saved
      try { localStorage.setItem(PREF_PREFIX + key, saved) } catch { /* ignore */ }
    }
  }
  if (value !== '') prefMem.set(key, value)
  return value === '' ? fallback : value
}
function prefSet(key, value) {
  const text = String(value)
  prefMem.set(key, text)
  try { localStorage.setItem(PREF_PREFIX + key, text) } catch { /* ignore */ }
  if (VAULT_ON) vault.set('pref:' + key, text)
}

/** 这台设备的稳定标识：钉钉授权结果按设备补查时用它兜底 */
const DEVICE_KEY = 'eab.shell.device'
function deviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY)
    if (!id) {
      const rand = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6)
      id = `dev_${Date.now().toString(36)}${rand}`
      localStorage.setItem(DEVICE_KEY, id)
    }
    return id
  } catch {
    return ''
  }
}

/** 所有出站请求的公共头：客户端类型 + 会话 Bearer + 设备号
 *  设备号从 M-A3 起走 x-eab-device：服务端 CORS 白名单（app.ts）已放行这个头，
 *  routes/auth.ts 的 deviceIdOf() 也从这里读，换机/重装后补查授权结果靠它。 */
function authHeaders(extra) {
  const t = getToken()
  const device = deviceId()
  return {
    'x-eab-client': 'mobile',
    ...(t ? { authorization: `Bearer ${t}` } : {}),
    ...(device ? { 'x-eab-device': device } : {}),
    ...(extra || {}),
  }
}

/* ─────────────── 传输安全：明文 http 下不许把凭据发出去 ───────────────
   自部署常见内网 http（http://192.168.x.x:8787），一刀切禁掉会打断正常使用；
   但"认证信息不明文裸传"是硬要求。折中：http（非本机回环）时，
   带凭据的请求先拦住，登录页出现确认条，用户点「仍然连接」才放行，选择记在本机。
   公网/域名一律走 https，不受这条影响。 */
const INSECURE_KEY = 'eab.shell.allowInsecure'
function isLoopbackHost(url) {
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(String(url || ''))
}
function isPlainHttp() {
  return /^http:\/\//i.test(API_BASE) && !isLoopbackHost(API_BASE)
}
function insecureAllowed() {
  try { return localStorage.getItem(INSECURE_KEY) === '1' } catch { return false }
}
function needsInsecureAck() {
  return isPlainHttp() && !insecureAllowed()
}
function allowInsecure() {
  try { localStorage.setItem(INSECURE_KEY, '1') } catch { /* ignore */ }
}
/** 这条请求会不会带上凭据：登录类接口和带令牌的接口都算 */
function carriesCredential(path) {
  return String(path).startsWith('/api/auth/') || Boolean(getToken())
}
/** 明文连接的确认条：只在"登录页正在显示 + 确实还没确认过"时露出来 */
function showInsecureWarn() {
  const box = $('login-warn')
  if (!box) return
  box.hidden = !(needsInsecureAck() && !$('screen-login').hidden)
}

async function api(path, opts = {}) {
  if (needsInsecureAck() && carriesCredential(path)) {
    showInsecureWarn()
    const e = new Error('明文 http 连接，已暂停发送登录凭据')
    e.status = 0
    e.code = 'EAB_INSECURE'
    throw e
  }
  const usedToken = getToken()
  const res = await fetch(withAs(path), {
    credentials: 'include',
    cache: 'no-store',
    ...opts,
    headers: authHeaders(opts.headers),
  })
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  // 请求发出去时手里有没有凭据、凭据还是不是当前这份：晚到的 401 不能算数
  const staleAuth = !usedToken || usedToken !== getToken()
  if (res.status === 401 && usedToken && !staleAuth && !path.startsWith('/api/auth/')) {
    // 会话过期或被吊销：回到接力登录，别让用户在半死不活的界面里点
    forgetIdentity('登录已过期，请重新登录')
    // 登录失效是唯一"要用户动手"的系统消息：发一条，点回来就是登录页
    try { pushSystemNotice('登录已失效', '点一下重新登录') } catch { /* 通知不可用不影响登录流程 */ }
  }
  if (!res.ok || (body && body.ok === false)) {
    const err = (body && (body.error || body)) || {}
    const message = err.message || err.msg || `请求失败（${res.status}）`
    const e = new Error(message)
    e.status = res.status
    e.code = err.code || ''
    e.staleAuth = staleAuth
    throw e
  }
  return body && body.ok === true ? body.data : body
}

/**
 * 临时提示。
 * 默认贴底部（操作完成类，不挡内容）；top:true 走顶部（失败/中断类，
 * 用户正低头看按钮，视线在上半屏），自己过一会儿消失。
 */
function toast(message, opts) {
  const el = $('toast')
  const top = opts?.top === true
  const ms = top ? 2600 : 1900
  el.textContent = message
  el.classList.toggle('is-top', top)
  el.hidden = false
  // 重播一次进场动画：连着两次提示时也要看得见"又弹了一下"
  el.classList.remove('is-in')
  void el.offsetWidth
  el.classList.add('is-in')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => {
    el.hidden = true
    el.classList.remove('is-in')
    el.classList.remove('is-top')
  }, ms)
}

/* ══════════════════════════════ 图标提示

   桌面端（EAB 服务端）的图标靠 hover 出深色气泡；手机没有 hover，改成"按住即出"：
   pointerdown 时把元素 data-tip 里的那句话浮到图标上方，抬手后留 900ms 再收。
   气泡只管显示、不拦事件，所以不会挡住长按选字、滑动和点击。 */

let tipHideTimer = 0

function hideTip(now) {
  clearTimeout(tipHideTimer)
  const el = $('tip')
  if (!el || el.hidden) return
  el.classList.remove('is-in')
  const drop = () => { if (!el.classList.contains('is-in')) el.hidden = true }
  if (now) drop()
  else tipHideTimer = setTimeout(drop, 130)
}

function showTipFor(target) {
  const text = target?.dataset?.tip
  const el = $('tip')
  if (!text || !el) return
  el.textContent = text
  el.hidden = false
  el.classList.remove('is-in')
  // 先摆位置再上动画：宽度要等内容写进去才量得准
  const r = target.getBoundingClientRect()
  const w = Math.min(el.offsetWidth || 0, window.innerWidth - 24)
  const half = (w || 120) / 2
  const left = Math.max(12 + half, Math.min(window.innerWidth - 12 - half, r.left + r.width / 2))
  const above = r.top > 60
  el.style.left = `${Math.round(left)}px`
  el.style.top = `${Math.round(above ? r.top - 6 : r.bottom + 6)}px`
  el.classList.toggle('is-above', above)
  void el.offsetWidth
  el.classList.add('is-in')
}

function wireIconTips() {
  const pick = (node) => (node && node.closest ? node.closest('[data-tip]') : null)
  document.addEventListener('pointerdown', (e) => {
    const hit = pick(e.target)
    if (!hit) { hideTip(true); return }
    clearTimeout(tipHideTimer)
    showTipFor(hit)
  }, true)
  document.addEventListener('pointerup', () => {
    clearTimeout(tipHideTimer)
    tipHideTimer = setTimeout(() => hideTip(), 900)
  }, true)
  document.addEventListener('pointercancel', () => hideTip(true), true)
  document.addEventListener('scroll', () => hideTip(true), true)
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/* ══════════════════════════════ 正文排版
 * 与桌面 Markdown.tsx、网页版 renderAnswer 同一套规则：块级逐行判定，行内最后处理。
 * 手机上多两件事：超宽表格和图表改成横向滑动而不是缩字号；/api 图片要带 Bearer 才能取回。
 */

const MD_FENCE = /^```([A-Za-z0-9+#._-]*)\s*$/
const MD_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const MD_HEAD = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/
const MD_ULI = /^(\s*)([-*+])[ \t]+(.*)$/
const MD_OLI = /^(\s*)(\d{1,3})[.)][ \t]+(.*)$/
const MD_QUOTE = /^\s*>[ \t]?(.*)$/
const MD_IMG_LINE = /^!\[([^\]]*)\]\(([^)]+)\)$/
const MD_TABLE_SEP = /^\s*\|?[\s:\-|]*-[\s:\-|]*\|?\s*$/

/** 这一行会不会开启新块：段落循环遇到它就要断开。 */
function isBlockStart(lines, i) {
  const line = lines[i]
  const t = line.trim()
  if (!t) return true
  if (MD_FENCE.test(t) || MD_HR.test(line) || MD_HEAD.test(line) || MD_QUOTE.test(line)) return true
  if (MD_IMG_LINE.test(t) || MD_ULI.test(line) || MD_OLI.test(line)) return true
  return t.includes('|') && i + 1 < lines.length && MD_TABLE_SEP.test(lines[i + 1])
}

/** 正文里的图片：/api 下的资源要带 Bearer，先留占位，渲染完再换成 blob URL。
 *  手机上没有"本机文件"这回事，Windows 路径的图不冒充图片，直接标出路径。 */
function mdImage(alt, rawSrc, inline) {
  const label = esc(alt || '')
  // 末尾可能带 "标题"，Windows 路径里还可能有空格，先剥标题再去空白
  const src = String(rawSrc || '').replace(/\s+"[^"]*"\s*$/, '').trim()
  if (!/^(https?:|data:|\/api\/|\/)/i.test(src)) {
    return `<span class="md-local-file" title="${esc(src)}">${label || esc(src)}</span>`
  }
  const api = /^\/api\//.test(src)
  const attr = api ? `data-api-src="${esc(src)}"` : `src="${esc(src)}"`
  const img = `<img alt="${label}" ${attr} loading="lazy" />`
  if (inline) return `<span class="md-inline-fig">${img}</span>`
  return `<figure class="md-fig">${img}${label ? `<figcaption>${label}</figcaption>` : ''}</figure>`
}

/** §145：长链接的软断点。正文只在空格断行，一整条 URL 塞不进一行时浏览器
    只能按字符硬切成两半；在 / ? & = 这些分隔符后面放一个 <wbr>，让它从语义位置折行。 */
// 分隔符后面才断；点号不算（会把 docs. / example.com 拆开），&amp; 这种实体也不拆
const MD_WICK_AT = /([/?#=_-]|&(?![a-zA-Z]+;))/g
function mdWick(html) {
  return String(html).replace(MD_WICK_AT, (m) => m + '<wbr>')
}
/** 裸链接识别：前面得有边界（行首、空白、中文标点），尾部标点留在链接外面 */
const MD_BARE_URL = /(^|[\s(（【「"'：:，,。；;、])(https?:\/\/[^\s<>"'）)】」』]+)/g
const MD_URL_TAIL = /[.,;:!?。"'）)】」』]+$/

/** 行内：先抽图片和行内代码，再转义，最后加粗/斜体/删除线/链接。 */
function mdInline(text) {
  const stash = []
  const keep = (html) => { stash.push(html); return `\u0000${stash.length - 1}\u0000` }
  let s = String(text == null ? '' : text)
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m, alt, src) => keep(mdImage(alt, src, true)))
  s = s.replace(/`([^`\n]+)`/g, (m, code) => keep(`<code>${esc(code)}</code>`))
  s = esc(s)
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  s = s.replace(/\[([^\]\n]+)\]\((https?:[^)\s]+|mailto:[^)\s]+)\)/g,
    (m, label, href) => keep(`<a href="${href}" data-ext="1" rel="noreferrer noopener">${mdWick(label)}</a>`))
  // 裸链接：正文里直接贴出来的 http(s) 地址也认成能点的链接（和豆包一致）。
  // 排在 markdown 链接之后，链接里的地址已经换成占位符，不会二次加工。
  s = s.replace(MD_BARE_URL, (m, pre, text) => {
    const tailMatch = text.match(MD_URL_TAIL)
    const tail = tailMatch ? tailMatch[0] : ''
    const url = tail ? text.slice(0, text.length - tail.length) : text
    // 只有真的像个地址（主机名带点）才认，别把「http://」后面的半句话全吞进去
    if (!/^https?:\/\/[^/\s]+\.[^/\s]{2,}/.test(url)) return m
    return pre + keep(`<a href="${url}" data-ext="1" rel="noreferrer noopener">${mdWick(url)}</a>`) + tail
  })
  return s.replace(/\u0000(\d+)\u0000/g, (m, idx) => stash[Number(idx)] || '')
}

/** §148：预览正文保真优先——只把裸地址认成链接，不解析 markdown（* _ [ ] 原样留着）。
    返回 DocumentFragment：文本节点 + <a data-ext>，靠 DOM 建节点，不拼 HTML。 */
function linkifyFragment(text) {
  const frag = document.createDocumentFragment()
  const s = String(text == null ? '' : text)
  const re = new RegExp(MD_BARE_URL.source, 'g')
  let last = 0
  let m = null
  while ((m = re.exec(s)) !== null) {
    const pre = m[1] || ''
    const body = m[2] || ''
    const at = m.index + pre.length
    const tailMatch = body.match(MD_URL_TAIL)
    const tail = tailMatch ? tailMatch[0] : ''
    const url = tail ? body.slice(0, body.length - tail.length) : body
    if (!/^https?:\/\/[^/\s]+\.[^/\s]{2,}/.test(url)) continue
    if (at > last) frag.append(document.createTextNode(s.slice(last, at)))
    const a = document.createElement('a')
    a.setAttribute('href', url)
    a.setAttribute('rel', 'noreferrer noopener')
    a.dataset.ext = '1'
    // 长链接在 / ? & = 后面留软断点，和正文同一套
    const tmp = document.createElement('span')
    tmp.innerHTML = mdWick(esc(url))
    a.append(...Array.from(tmp.childNodes))
    frag.append(a)
    last = at + url.length
    re.lastIndex = last
  }
  if (last < s.length) frag.append(document.createTextNode(s.slice(last)))
  return frag
}

/** 代码围栏：chart 交给图表运行时，其余按代码块显示；流式未闭合时标“生成中”。 */
function mdFence(lang, body, closed) {
  const L = String(lang || '').toLowerCase()
  const chart = window.EabChart
  if (chart) {
    if (L === 'chart') return mdChart(chart, body, closed)
    if ((!L || L === 'json') && chart.isChartSpecCode(body)) return mdChart(chart, body, closed)
    // 流式里的图表 JSON 还没写全，isChartSpecCode 认不出来：先按"正在画"留白，别闪一段代码
    if (closed !== true && (!L || L === 'json') && /^\s*\{\s*"?(type|chartType|series|data)/.test(body)) {
      return mdChart(chart, body, false)
    }
  }
  const label = esc(L || '代码') + (closed ? '' : ' · 生成中')
  // 语言标签兼作复制按钮：点一下复制整段，按住先看有多少行
  const lines = String(body || '').split('\n').length
  const tip = `代码 · ${lines} 行 · 点一下复制`
  return `<div class="md-code${closed ? '' : ' is-live'}"><button class="md-code-lang" type="button" data-code-copy="1" data-tip="${tip}">${label}</button><pre><code>${esc(body)}</code></pre></div>`
}

function mdChart(chart, body, closed = true) {
  let html = ''
  /* 流式期间这段 JSON 必然是残缺的：按 partial 交给运行时，画不出来就先留白，
     千万不要把"解析失败"甩到用户脸上再自己变成功——那是两帧之间的假故障。 */
  try { html = chart.renderChartBlock(body, { partial: closed !== true }) } catch { html = '' }
  if (!html && closed !== true) return '<div class="md-chart is-pending" aria-busy="true"></div>'
  if (!html) return `<div class="md-code"><button class="md-code-lang" type="button" data-code-copy="1" data-tip="chart 源码 · 点一下复制">chart</button><pre><code>${esc(body)}</code></pre></div>`
  // 图表的规模从 spec 里数：几个系列、多少数据点。服务端的规格是
  // {type,title,data:[[标签, 数值], ...]} 这一路，也有 {series:[{data:[...]}]} 这一路，两种都认。
  let tip = '图表 · 点开全屏'
  try {
    const spec = JSON.parse(body)
    const arr = (v) => (Array.isArray(v) ? v : [])
    const series = arr(spec?.series).length ? arr(spec.series) : arr(spec?.data?.series)
    let points = series.reduce((n, s) => n + arr(s?.data).length, 0)
    if (!points) {
      const rows = arr(spec?.data)
      if (rows.length && Array.isArray(rows[0])) points = rows.length
      else if (rows.length && typeof rows[0] === 'object') points = rows.length
    }
    const bits = ['图表']
    if (series.length) bits.push(`${series.length} 个系列`)
    if (points) bits.push(`${points} 个数据点`)
    bits.push('点开全屏')
    tip = bits.join(' · ')
  } catch { /* spec 解析不了就用默认那句 */ }
  return `<div class="md-chart" data-tip="${tip}">${html}</div>`
}

/** 块级列表：支持一层缩进嵌套，续行并进上一项。 */
function mdList(lines, start, ordered) {
  const tag = ordered ? 'ol' : 'ul'
  const first = lines[start].match(ordered ? MD_OLI : MD_ULI)
  const indent = first[1].length
  const items = []
  let i = start
  while (i < lines.length) {
    const li = lines[i].match(ordered ? MD_OLI : MD_ULI)
    if (!li) {
      if (items.length && lines[i].trim() && !isBlockStart(lines, i)) {
        items[items.length - 1].extra.push({ html: `<br>${mdInline(lines[i].trim())}` })
        i += 1
        continue
      }
      break
    }
    if (li[1].length < indent) break
    if (li[1].length > indent) {
      const sub = mdList(lines, i, Boolean(lines[i].match(MD_OLI)))
      if (items.length) items[items.length - 1].extra.push({ html: sub.html })
      i = sub.next
      continue
    }
    items.push({ text: li[3], extra: [] })
    i += 1
  }
  let html = `<${tag}>`
  for (const it of items) {
    html += `<li>${mdInline(it.text)}${it.extra.map((e) => e.html).join('')}</li>`
  }
  return { html: `${html}</${tag}>`, next: i }
}

/** 管道表格：首行表头，第二行分隔线；超宽交给容器横向滑动。 */
function isMarkdownTable(block) {
  const lines = block.split('\n').filter((l) => l.trim())
  return lines.length >= 2 && /^\|?.*\|.*$/.test(lines[0].trim()) && MD_TABLE_SEP.test(lines[1])
}

function renderTable(block) {
  const rows = block.split('\n').filter((l) => l.trim())
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  const head = cells(rows[0])
  const body = rows.slice(2).map(cells)
  /* 列数写进 --cols：CSS 用它算每列能分到多宽，短表就不再因为 84px 死下限被推去横滑 */
  let html = `<div class="tbl" style="--cols:${head.length}" data-cols="${head.length}"><table><thead><tr>`
  for (const h of head) html += `<th>${mdInline(h)}</th>`
  html += '</tr></thead><tbody>'
  for (const row of body) {
    html += '<tr>'
    for (let i = 0; i < head.length; i += 1) html += `<td>${mdInline(row[i] || '')}</td>`
    html += '</tr>'
  }
  return `${html}</tbody></table></div>`
}

/* tool-leak:start —— 与 @eab/domain/src/tool-leak.ts 同一套规则，改一边就得改另一边。
   手机端是浏览器经典脚本，没法 import TS，所以留一份镜像，由 .eab-dev/tool-leak-parity.mjs 逐条比对。 */
/** 模型偶尔把工具调用协议当正文吐出来。这些不是回答，不能原样给用户看。 */
const TOOL_HOLD = [
  '<tool_call>', '</tool_call>', '<tool_calls>', '</tool_calls>',
  '<tool_result>', '</tool_result>', '<tool_use>', '</tool_use>',
  '<function=',
]

/** 正文里的 ``` 围栏段不能被清洗：那里的 <tool_call> 是文档示例 */
function splitToolFences(text) {
  const out = []
  let buf = []
  let fenced = false
  const flush = () => {
    if (!buf.length) return
    out.push({ fenced, body: buf.join('\n') })
    buf = []
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (!fenced) { flush(); buf.push(line); fenced = true } else { buf.push(line); flush(); fenced = false }
      continue
    }
    buf.push(line)
  }
  flush()
  return out
}

/** 流式打到一半的 `<fun` 先扣住不显示，等后一个字凑上来再判 */
function holdHalfTag(text) {
  const s = text.replace(/[ \t]+$/, '')
  const at = s.lastIndexOf('<')
  if (at < 0) return text
  const tail = s.slice(at)
  if (tail.length > 24) return text
  if (TOOL_HOLD.some((tag) => tag.startsWith(tail))) return s.slice(0, at)
  return text
}

function sanitizeToolLeak(raw) {
  const text = String(raw == null ? '' : raw)
  if (!text) return ''
  const segs = splitToolFences(text)
  const out = segs.map((seg, i) => {
    if (seg.fenced) return seg.body
    let s = seg.body
    // 成对的整块：连里面的内容一起扔（里面通常只有参数，人不看）
    s = s.replace(/<tool_calls?\b[^>]*>[\s\S]*?<\/tool_calls?>/gi, '')
    // 没有闭合的残块：流式时最常见，从开标签起后面全不算正文
    s = s.replace(/<tool_calls?\b[^>]*>[\s\S]*$/i, '')
    // 裸标签：只去掉标志，里面的文字留下
    s = s.replace(/<\/?(?:tool_(?:call|result|use)s?|function)\b[^>]*>/gi, '')
    return i === segs.length - 1 ? holdHalfTag(s) : s
  })
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').trim()
}
/* tool-leak:end */

/** 正文入口：流式过程中反复调用也安全，未闭合的围栏不会吞掉后文。 */
function formatText(raw) {
  const lines = sanitizeToolLeak(raw).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i += 1; continue }

    const fence = line.trim().match(MD_FENCE)
    if (fence) {
      const buf = []
      let closed = false
      i += 1
      while (i < lines.length) {
        if (/^```\s*$/.test(lines[i].trim())) { closed = true; i += 1; break }
        buf.push(lines[i])
        i += 1
      }
      out.push(mdFence(fence[1], buf.join('\n'), closed))
      continue
    }

    if (MD_HR.test(line)) { out.push('<hr />'); i += 1; continue }

    const head = line.match(MD_HEAD)
    if (head) {
      const level = head[1].length
      out.push(`<h${level} class="md-h md-h${level}">${mdInline(head[2])}</h${level}>`)
      i += 1
      continue
    }

    const img = line.trim().match(MD_IMG_LINE)
    if (img) { out.push(mdImage(img[1], img[2], false)); i += 1; continue }

    if (MD_QUOTE.test(line)) {
      const buf = []
      while (i < lines.length && MD_QUOTE.test(lines[i])) {
        buf.push(lines[i].replace(MD_QUOTE, '$1'))
        i += 1
      }
      out.push(`<blockquote>${buf.map(mdInline).join('<br>')}</blockquote>`)
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && MD_TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const buf = []
      while (i < lines.length && lines[i].includes('|')) { buf.push(lines[i]); i += 1 }
      out.push(renderTable(buf.join('\n')))
      continue
    }

    const ul = line.match(MD_ULI)
    const ol = line.match(MD_OLI)
    if (ul || ol) {
      const list = mdList(lines, i, Boolean(ol))
      out.push(list.html)
      i = list.next
      continue
    }

    const buf = []
    while (i < lines.length && !isBlockStart(lines, i)) { buf.push(lines[i]); i += 1 }
    if (!buf.length) { buf.push(lines[i]); i += 1 }
    out.push(`<p>${buf.map(mdInline).join('<br>')}</p>`)
  }
  return out.join('')
}

/* /api 图片带 Bearer 取回的缓存：同一条消息反复重渲染也不会重复请求 */
const apiImageCache = new Map()

function hydrateApiImages(root) {
  if (!root || !root.querySelector) return
  for (const img of root.querySelectorAll('img[data-api-src]')) {
    const src = img.getAttribute('data-api-src')
    if (!src || img.dataset.hydrating) continue
    img.dataset.hydrating = '1'
    const cached = apiImageCache.get(src)
    if (cached) { img.src = cached; continue }
    fetch(withAs(src), { headers: authHeaders(), credentials: 'include', cache: 'no-store' })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(String(res.status)))))
      .then((blob) => {
        const url = URL.createObjectURL(blob)
        apiImageCache.set(src, url)
        img.src = url
      })
      .catch(() => { img.removeAttribute('data-api-src'); img.classList.add('is-broken') })
  }
}

/** 正文里的图片点开看大图、链接交给系统浏览器：只绑一次，靠 data-bound 记。 */
function bindContentActions(root) {
  if (!root || !root.querySelectorAll) return
  for (const img of root.querySelectorAll('.md-fig img, .md-inline-fig img')) {
    if (img.dataset.bound) continue
    img.dataset.bound = '1'
    // 图片加载完把真实像素写进按住提示：不用点开也知道是多大一张
    const fig = img.closest('.md-fig, .md-inline-fig')
    const stamp = () => {
      if (!fig) return
      const w = img.naturalWidth
      const h = img.naturalHeight
      fig.dataset.tip = w && h ? `图片 ${w}×${h} · 点开看大图` : '图片 · 点开看大图'
    }
    if (img.complete) stamp()
    else img.addEventListener('load', stamp, { once: true })
    img.addEventListener('click', () => {
      if (img.getAttribute('src')) openImageViewer(img.getAttribute('src'))
    })
  }
  // 代码块的语言标签兼复制按钮
  for (const btn of root.querySelectorAll('[data-code-copy]')) {
    if (btn.dataset.bound) continue
    btn.dataset.bound = '1'
    btn.addEventListener('click', async () => {
      const code = btn.parentElement?.querySelector('code')?.textContent || ''
      const lines = code ? code.split('\n').length : 0
      try {
        await navigator.clipboard.writeText(code)
        toast(`已复制 · ${lines} 行`)
      } catch {
        toast('复制不了，长按选中试试')
      }
    })
  }
  for (const a of root.querySelectorAll('a[data-ext]')) {
    if (a.dataset.bound) continue
    a.dataset.bound = '1'
    a.addEventListener('click', (ev) => {
      ev.preventDefault()
      const href = a.getAttribute('href')
      if (!href) return
      if (!openExternal(href)) toast('这台设备打不开链接')
    })
  }
  for (const card of root.querySelectorAll('.md-chart')) {
    if (card.dataset.bound) continue
    card.dataset.bound = '1'
    let sx = 0
    let sy = 0
    let moved = false
    card.addEventListener('touchstart', (e) => {
      const t = e.touches[0]
      sx = t.clientX
      sy = t.clientY
      moved = false
    }, { passive: true })
    card.addEventListener('touchmove', (e) => {
      const t = e.touches[0]
      if (Math.abs(t.clientX - sx) > 8 || Math.abs(t.clientY - sy) > 8) moved = true
    }, { passive: true })
    card.addEventListener('click', () => { if (!moved) openChartViewer(card) })
  }
  /* 宽表格、长代码行：真的横向放不下才值得进层，点一下摊开看（§239）。
     手势判定和图表一样：手指移动超过 8px 算滑动，不算点。 */
  for (const block of root.querySelectorAll('.tbl, .md-code')) {
    if (block.dataset.boundTap) continue
    block.dataset.boundTap = '1'
    let sx = 0
    let sy = 0
    let moved = false
    block.addEventListener('touchstart', (e) => {
      const t = e.touches[0]
      sx = t.clientX
      sy = t.clientY
      moved = false
    }, { passive: true })
    block.addEventListener('touchmove', (e) => {
      const t = e.touches[0]
      if (Math.abs(t.clientX - sx) > 8 || Math.abs(t.clientY - sy) > 8) moved = true
    }, { passive: true })
    block.addEventListener('click', (e) => {
      if (moved) return
      // 语言标签是"复制"，不是放大
      if (e.target.closest && e.target.closest('button')) return
      // 正在选字（长按选词、拖选）时别抢
      const sel = window.getSelection && window.getSelection()
      if (sel && String(sel).trim()) return
      const scroller = block.classList.contains('tbl') ? block : block.querySelector('pre')
      if (!scroller || scroller.scrollWidth <= scroller.clientWidth + 2) return
      openWideViewer(block)
    })
  }
}

/** 渲染完正文后统一补：Bearer 图片、点击行为。 */
function enhanceContent(root) {
  hydrateApiImages(root)
  bindContentActions(root)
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

/* ══════════════════════════════ 登录（账号密码 / 钉钉授权 / 接力码）
 *
 * 三条路都收口到同一个结果：本机拿到一份 Bearer（TOKEN_KEY）+ 一份身份（PERSON_KEY）。
 * 之后所有请求都带 Authorization，不依赖跨源 Cookie —— APK 里页面在 https://localhost，
 * 接口在另一台机器的 http://ip:port，浏览器不会带上那边的 Cookie。
 */

/** 账号密码：本地派生出 verifier 再发，明文密码不出这台手机 */
async function passwordLogin(account, password) {
  const kdf = window.EabKdf
  if (!kdf || typeof kdf.deriveClientVerifier !== 'function') {
    throw new Error('登录组件没加载完整，请重开 App 再试')
  }
  const verifier = kdf.deriveClientVerifier(password)
  const data = await api('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, verifier }),
  })
  if (!data?.token) throw new Error('这台服务还不支持 App 登录，请先在服务器上升级 EAB')
  setToken(data.token)
  if (data.person) setPerson(data.person)
  return data
}

/** 有原生桥就交给系统：http(s) 走浏览器，dingtalk:// 直接拉起钉钉客户端。
 *  返回是否真的拉起来了（老版本壳返回 void，按"已尝试"处理）。 */
function openExternal(url) {
  const bridge = window.eabNative
  if (bridge && typeof bridge.openExternal === 'function') {
    try {
      const ok = bridge.openExternal(url)
      return ok !== false
    } catch { /* 退回页面内跳转 */ }
  }
  return false
}

/** 钉钉授权页在钉钉自己的 WebView 里打开：用户已经登录钉钉，只剩"同意授权"一步 */
function dingTalkDeepLink(authUrl) {
  return `dingtalk://dingtalkclient/page/link?url=${encodeURIComponent(authUrl)}&pc_slide=false`
}

const DT_KEY = 'eab.shell.dt'
let dtTimer = 0
let dtTries = 0
let dtDone = false
/** 是否真的在等这张票：回前台检测"人回来了但没授权"要用它 */
let dtWaiting = false
let dtGiveUpTimer = 0
let dtSettleTimer = 0
/** 同一次授权只允许有一个"落地"过程：页面轮询和原生线程可能同时拿到 ready */
let dtFinishing = null

function setPendingTicket(ticket) {
  try { localStorage.setItem(DT_KEY, JSON.stringify({ ticket, at: Date.now() })) } catch { /* ignore */ }
}
function getPendingTicket() {
  try {
    const raw = JSON.parse(localStorage.getItem(DT_KEY) || 'null')
    if (!raw || !raw.ticket) return null
    if (Date.now() - Number(raw.at || 0) > 5 * 60 * 1000) { localStorage.removeItem(DT_KEY); return null }
    return raw
  } catch { return null }
}
function clearPendingTicket() {
  try { localStorage.removeItem(DT_KEY) } catch { /* ignore */ }
}

function stopDingTalkWait() {
  clearInterval(dtTimer)
  dtTimer = 0
  dtTries = 0
  dtWaiting = false
  clearTimeout(dtGiveUpTimer)
  clearTimeout(dtSettleTimer)
  try { window.eabNative?.stopDingTalkLoginWatch?.() } catch { /* 老壳没有这个方法 */ }
  const btn = $('login-dingtalk')
  if (btn) { btn.disabled = false; btn.classList.remove('is-wait') }
  setDingBtnState('idle')
}

/* 钉钉按钮的三态全部写在按钮里：外面那行"正在确认…"会跟表单抢位置，
   而且切到账号密码后它还挂在输入框上面（这是之前那个 bug 的来历）。 */
const DT_BTN_TEXT = { idle: '钉钉授权登录', wait: '等待钉钉授权' }
function setDingBtnState(state) {
  const btn = $('login-dingtalk')
  if (!btn) return
  const next = state === 'wait' ? 'wait' : 'idle'
  btn.dataset.state = next
  const text = $('login-ding-text')
  if (text) text.textContent = DT_BTN_TEXT[next]
  const spin = $('login-ding-spin')
  if (spin) spin.hidden = next !== 'wait'
  btn.classList.toggle('is-wait', next === 'wait')
  // 等待中保持品牌底不置灰：它是"正在进行"，不是"不可用"
  btn.disabled = next === 'wait'
}

/**
 * 拿到 ready 的结果后真正进主页。
 *
 * 这里多一步校验：先用拿到的 token 打一次 /api/auth/me。
 * 早期版本直接进主页，一旦 token 不被认（换库、会话被吊销、服务端指向另一套环境），
 * 会先闪进主页再被 401 踢回登录页，用户看到的就是"停在登录页、什么都没发生"。
 * 现在校验不过就把原因写在登录页上，至少能看出卡在哪。
 */
async function finishDingTalkLogin(data) {
  if (dtFinishing) return dtFinishing
  if (dtDone) return false
  if (!data?.token) {
    loginError('钉钉授权回来了，但没拿到登录凭据，请再点一次「钉钉授权登录」')
    return false
  }
  dtDone = true
  // 先把手里的轮询停掉：否则原生线程和页面各自拿到 ready 会一起冲进来重复登录
  stopDingTalkWait()
  dtFinishing = (async () => {
    setToken(data.token)
    if (data.person) setPerson(data.person)
    try {
      const me = await api('/api/auth/me')
      if (me?.person) setPerson(me.person)
    } catch (e) {
      const status = Number(e?.status || 0)
      if (status === 401 || status === 403) {
        dtDone = false
        setToken('')
        // 一分钟内别再用同一份结果重试，避免"401 → 补查 → 又 401"打转
        try { localStorage.setItem('eab.shell.dtSkip', String(Date.now() + 60 * 1000)) } catch { /* ignore */ }
        loginError(
          status === 403
            ? '钉钉授权成功了，但这个账号还没有 App 使用权限，让管理员在「渠道 → 钉钉」里同步一次组织架构。'
            : `钉钉授权成功了，但这台服务认不出这个登录状态（${e?.message || status}）。把这句话发我。`,
        )
        return false
      }
      // 网络类错误：先按成功处理，别把能用的登录卡在门口
    }
    clearPendingTicket()
    try {
      enterApp()
    } catch (e) {
      loginError(`已经登录成功，但界面初始化失败：${e?.message || e}`)
      return true
    }
    return true
  })().finally(() => { dtFinishing = null })
  return dtFinishing
}

/** 取走原生替我们保留的票据结果：钉钉在前台时原生线程先拿到了结果 */
function applyNativeDingTalkResult() {
  let raw = ''
  try { raw = window.eabNative?.takeDingTalkResult?.() || '' } catch { return false }
  if (!raw) return false
  let res = null
  try { res = JSON.parse(raw) } catch { return false }
  const data = res?.data && typeof res.data === 'object' ? res.data : res
  if (data?.status !== 'ready' || !data.token) return false
  finishDingTalkLogin(data).catch(() => { /* 已在校验里提示过 */ })
  return true
}

/** 原生拿到票据后的回调钩子（页面被节流时可能晚到，回前台会再补一次） */
window.eabDingTalkReady = () => {
  try { applyNativeDingTalkResult() } catch { /* ignore */ }
}

/** 按设备补查：手里那张票对不上时（点了两下、页面被回收重开）就靠它兜底 */
async function tryDeviceResume() {
  if (dtDone) return false
  // 刚主动退出过就别自动登回去，否则按设备补查会把人"粘"在登录态里
  try {
    if (Number(localStorage.getItem('eab.shell.dtSkip') || 0) > Date.now()) return false
  } catch { /* ignore */ }
  const dev = deviceId()
  if (!dev) return false
  let res = null
  try {
    res = await api('/api/auth/mobile/dingtalk/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: dev }),
    })
  } catch {
    return false
  }
  if (res?.status === 'ready' && res.token) {
    return await finishDingTalkLogin(res)
  }
  return false
}

/** 等服务端那张票变成 ready（用户在钉钉里点完授权） */
async function pollDingTalkOnce() {
  if (dtDone) return true
  if (applyNativeDingTalkResult()) return true
  const pending = getPendingTicket()
  if (!pending) {
    // 本地票没了但可能刚刚授权过：问一次服务端这台设备最近的结果
    return await tryDeviceResume()
  }
  let res = null
  try {
    res = await api('/api/auth/mobile/dingtalk/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: pending.ticket }),
    })
  } catch (e) {
    if (e?.status === 404 || e?.status === 410) {
      // 票对不上（超时、服务重启、或连着点两下生成了两张票）：先按设备补查一次
      if (await tryDeviceResume()) return true
      giveUpDingTalkWait('这次授权没等到结果，再点一次')
      return false
    }
    dtTries += 1
    return false
  }
  if (res?.status === 'ready' && res.token) {
    return await finishDingTalkLogin(res)
  }
  dtTries += 1
  return false
}

function startDingTalkWait() {
  stopDingTalkWait()
  dtDone = false
  dtWaiting = true
  setDingBtnState('wait')
  loginError('')

  // 页面自己也轮询（回到前台能立刻接上）；同时把票据交给原生后台盯着 ——
  // 钉钉在前台时 WebView 定时器会被系统节流，只有原生线程能在授权成功的一刻发通知把用户叫回来。
  const pending = getPendingTicket()
  if (pending?.ticket) {
    try { window.eabNative?.watchDingTalkLogin?.(API_BASE, pending.ticket) } catch { /* 老壳忽略 */ }
  }

  dtTimer = setInterval(() => {
    pollDingTalkOnce().catch(() => { /* 网络抖动，下一轮再试 */ })
  }, 1200)
  // 立刻先探一次：授权很快完成的情况下不用干等一个间隔
  pollDingTalkOnce().catch(() => { /* 下一轮 */ })
  // 兜底：两分钟一直没动静就收兵，别把人挂在一个永远"等待中"的按钮上
  clearTimeout(dtGiveUpTimer)
  dtGiveUpTimer = setTimeout(() => {
    if (dtDone || !dtWaiting) return
    giveUpDingTalkWait('授权没有等到结果，再点一次')
  }, 120000)
}

/** 判定这次授权没完成：收掉等待态、清票、顶部提示一句，按钮回到「钉钉授权登录」 */
function giveUpDingTalkWait(message) {
  if (dtDone) return
  dtWaiting = false
  clearTimeout(dtGiveUpTimer)
  clearTimeout(dtSettleTimer)
  clearPendingTicket()
  stopDingTalkWait()
  setDingBtnState('idle')
  if (message) toast(message, { top: true })
}

/** 回到前台：连续补探三次，避免刚恢复网络时第一次请求失败就认命 */
function resumeDingTalkWait() {
  if (dtDone) return
  // 手里没票也可能刚授权过（页面被回收重开），一并按设备补查
  for (const delay of [0, 700, 1800]) {
    setTimeout(() => {
      if (dtDone) return
      pollDingTalkOnce().catch(() => { /* 下一轮 */ })
    }, delay)
  }
}

let dtBusy = false
async function beginDingTalkLogin() {
  // 连点两下会生成两张票：钉钉那边回填的可能不是本地记的这张，然后就永远等不到
  if (dtBusy) return
  dtBusy = true
  const btn = $('login-dingtalk')
  if (btn) btn.disabled = true
  try {
    const started = await api('/api/auth/mobile/dingtalk/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 把「我连的是哪个地址」一并报上去：服务端据此生成回调，端口不会掉
      body: JSON.stringify({ deviceId: deviceId(), origin: API_BASE }),
    })
    if (!started?.url) throw new Error('服务端没有返回钉钉授权地址')
    setPendingTicket(started.ticket || '')
    startDingTalkWait()

    // 首选：直接把钉钉客户端拉起来，在钉钉里点一下"同意"就完事
    if (openExternal(dingTalkDeepLink(started.url))) {
      // 3.5 秒还没离开本页，说明钉钉没被拉起（没装/被系统拦），退回浏览器授权
      let leftApp = false
      const onLeave = () => {
        if (document.visibilityState === 'hidden') leftApp = true
      }
      document.addEventListener('visibilitychange', onLeave)
      setTimeout(() => {
        document.removeEventListener('visibilitychange', onLeave)
        if (leftApp || document.visibilityState === 'hidden' || !getPendingTicket()) return
        if (!openExternal(started.url)) location.href = started.url
      }, 3500)
      return
    }

    // 没有原生桥或钉钉拉不起来：退回系统浏览器
    if (!openExternal(started.url)) location.href = started.url
  } finally {
    dtBusy = false
  }
}

/* ══════════════════════════════ 登录（手机接力） */

/** 丢掉本机身份并回到登录页；message 用于告诉用户为什么 */
function forgetIdentity(message) {
  setToken('')
  setPerson(null)
  // 本地镜像跟着走：换账号不能把上一个人的对话留在缓存里
  void mirrorClear()
  // §298 账号都换了：这一轮的票据一并作废，旧请求谁都别想再往屏上写
  liveTurn = null
  resetStreamView()
  clearInterval(S.pollTimer)
  S.pollTimer = 0
  S.streaming = false
  S.sessions = []
  S.sessionId = null
  S.view = 'list'
  if (S.es) { try { S.es.abort() } catch { /* ignore */ } S.es = null }
  showScreen('login')
  // 为什么掉回登录页属于"刚刚发生了什么"，顶部说一句就够，别在页面上留一个常驻红块
  if (message) toast(message, { top: true })
}

function loginError(message) {
  // 明文连接被拦这件事已经有琥珀色确认条在讲，不走红字，免得同一句话说两遍
  let text = message || ''
  if (/明文\s*http/i.test(text)) {
    text = ''
    showInsecureWarn()
  }
  const box = $('login-err')
  box.textContent = text
  box.hidden = !text
}

/** 接力码换一份员工会话：服务端已经把 token 放在回包里（x-eab-client: mobile） */
async function relayLogin(code) {
  const data = await api('/api/chat/relay/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  })
  if (!data?.token) {
    throw new Error('这台服务的版本还不支持手机登录，请先在服务器上升级 EAB')
  }
  setToken(data.token)
  // 拿一次身份，纯展示用；拿不到不影响使用
  try {
    const me = await api('/api/auth/me')
    setPerson(me?.person || me || null)
  } catch { /* ignore */ }
  return data
}

/** 进入工作台；接力时顺带把电脑上那个对话接过来 */
/** 拿一次当前身份存本地，头像和「我的」页才有真实姓名 */
async function syncPerson() {
  if (!getToken()) return null
  try {
    const res = await fetch(withAs('/api/auth/me'), {
      credentials: 'include',
      cache: 'no-store',
      headers: authHeaders(),
    })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    const person = body?.data?.person || null
    if (person) setPerson(person)
    S.pwConfigured = Boolean(body?.data?.passwordConfigured)
    return person
  } catch {
    return null
  }
}

/** 启动时先校验一次：换过服务地址、或者这份会话已经被吊销，就别放进列表页吃 401 */
async function verifyToken() {
  if (!getToken()) return { status: 0, message: '' }
  if (!tokenMatchesServer()) {
    return { status: 0, message: '换过服务地址了，这台服务需要重新登录一次' }
  }
  try {
    // 最多等 4 秒：刚回前台或信号差时不该把首屏卡死在这个校验上
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 4000)
    let res
    try {
      res = await fetch(withAs('/api/auth/me'), {
        credentials: 'include',
        cache: 'no-store',
        headers: authHeaders(),
        signal: ctrl.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (res.status === 401 || res.status === 403) {
      const body = await res.json().catch(() => null)
      const detail = body?.error?.message || body?.message || ''
      return {
        status: res.status,
        message: detail
          ? `登录状态已失效（${detail}），请重新登录一次`
          : '登录状态已失效，请重新登录一次',
      }
    }
    return null
  } catch {
    // 网络类错误不拦：可能是刚回前台，交给后面的请求各自报错
    return null
  }
}

function enterApp(relay) {
  loginError('')
  renderMe()
  /* §299 重新登录会换一张 token，但人还是这个人：先把老键那份本机数据接回来，再进列表 */
  const ready = syncPerson().then(() => mirrorAdopt()).catch(() => 0)
  ready.then(() => renderMe())
  if (relay?.sessionId) {
    ready.then(() => {
      openChat(relay.sessionId, relay.sessionTitle || '')
      loadSessions()
    })
  } else {
    // §170：本地有列表就立刻落到上次那一屏（loadSessions 里那条），网络那份只做校正；
    // 首次安装本地是空的，等网络这份到了再落（finally 那条）
    ready.then(() => loadSessions()).finally(() => { if (!S.sessionId && S.sessions.length) landOnChat() })
  }
  openEvents()
  // 登录成功进主界面，同样过一会儿问一次更新（与 boot 里那条不会重复弹）
  setTimeout(() => { checkAppUpdate({ silent: true }) }, 2500)
}

/**
 * 登录页三种形态，同一时刻只允许一种：ding / pw / relay。
 * 之前写成了"钉钉按钮"和"表单"互相切、接力码自己开合，
 * 于是账号密码和接力码能同时展开，两套输入框叠在一屏。
 */
let loginMode = 'ding'
// 默认就当钉钉可用：先画出来再问服务端，避免首帧只露账号密码
let dingTalkReady = true

function applyLoginMode() {
  // 钉钉没配置时，ding 这一形态没有意义，落到账号密码
  const mode = loginMode === 'ding' && !dingTalkReady ? 'pw' : loginMode
  $('login-dingtalk').hidden = mode !== 'ding'
  $('login-form').hidden = mode !== 'pw'
  $('login-relay').hidden = mode !== 'relay'
  // 钉钉按钮不在台上就别留着后台轮询：它会把状态改回去，人却看不见按钮
  if (mode !== 'ding' && dtWaiting) stopDingTalkWait()

  const pwToggle = $('login-pw-toggle')
  const relayToggle = $('login-relay-toggle')
  // 两个槽位永远放"另外两种方式"：A 在 ding↔pw 之间切，B 在 relay↔pw 之间切
  pwToggle.hidden = !dingTalkReady
  pwToggle.textContent = mode === 'ding' ? '用账号密码登录' : '用钉钉授权登录'
  relayToggle.textContent = mode === 'relay' ? '用账号密码登录' : '用手机接力码登录'
  $('login-alt-sep').hidden = !dingTalkReady
  // 明文 http 的确认条跟着登录页走：换到别的页就跟着藏起来
  showInsecureWarn()
}

function setupLogin() {
  const account = $('login-account')
  const password = $('login-password')
  const form = $('login-form')
  const submit = $('login-submit')
  const pwToggle = $('pw-toggle')
  const dingBtn = $('login-dingtalk')
  const relayToggle = $('login-relay-toggle')
  const codeInput = $('login-code')
  const codeSubmit = $('login-submit-code')

  /* ── 三种方式互斥切换：任一时刻只露一套输入 ── */
  $('login-pw-toggle').addEventListener('click', () => {
    loginMode = loginMode === 'ding' ? 'pw' : 'ding'
    loginError('')
    applyLoginMode()
    if (loginMode === 'pw') setTimeout(() => account.focus(), 60)
  })

  /* ── 账号密码 ── */
  const syncSubmit = () => {
    submit.disabled = !(account.value.trim() && password.value)
  }
  account.addEventListener('input', syncSubmit)
  password.addEventListener('input', syncSubmit)

  pwToggle.addEventListener('click', () => {
    const show = password.type === 'password'
    password.type = show ? 'text' : 'password'
    pwToggle.textContent = show ? '隐藏' : '显示'
  })

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    if (submit.disabled) return
    submit.disabled = true
    submit.textContent = '登录中…'
    loginError('')
    try {
      await passwordLogin(account.value.trim(), password.value)
      password.value = ''
      submit.textContent = '登录'
      syncSubmit()
      stopDingTalkWait()
      enterApp()
    } catch (err) {
      submit.textContent = '登录'
      syncSubmit()
      loginError(err.message || '登录失败，请检查账号密码')
      password.select?.()
    }
  })

  /* ── 钉钉授权 ── */
  dingBtn.addEventListener('click', async () => {
    setDingBtnState('wait')
    loginError('')
    try {
      await beginDingTalkLogin()
    } catch (err) {
      setDingBtnState('idle')
      loginError(err.message || '打不开钉钉授权，请稍后再试')
    }
  })

  /* ── 接力码（兜底，默认折起来） ── */
  const readCode = () => codeInput.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8)
  const syncCode = () => {
    const raw = readCode()
    const shown = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw
    if (shown !== codeInput.value) codeInput.value = shown
    codeSubmit.disabled = raw.length !== 8
  }
  codeInput.addEventListener('input', syncCode)
  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); codeSubmit.click() }
  })

  relayToggle.addEventListener('click', () => {
    // 在接力码里再点一下就回账号密码（那一屏还有个「用钉钉授权登录」可回主路）
    loginMode = loginMode === 'relay' ? 'pw' : 'relay'
    loginError('')
    applyLoginMode()
    if (loginMode === 'relay') setTimeout(() => codeInput.focus(), 60)
  })

  codeSubmit.addEventListener('click', async () => {
    const code = readCode()
    if (code.length !== 8) return
    codeSubmit.disabled = true
    codeSubmit.textContent = '连接中…'
    loginError('')
    try {
      const relay = await relayLogin(code)
      codeInput.value = ''
      codeSubmit.textContent = '连接'
      enterApp(relay)
    } catch (err) {
      codeSubmit.disabled = false
      codeSubmit.textContent = '连接'
      loginError(err.message || '连接失败，再试一次')
    }
  })

  /* ── 换服务 ── */
  $('login-change').addEventListener('click', () => {
    location.href = './index.html?manage=1'
  })

  /* ── 明文 http 确认：点过之后才允许把凭据发出去 ── */
  $('login-warn-ok').addEventListener('click', () => {
    allowInsecure()
    $('login-warn').hidden = true
    loginError('')
    refreshLoginMethods()
    applyLoginMode()
  })

  /* ── 进来先问服务端：公司叫什么、钉钉能不能用 ── */
  refreshLoginMethods()
  applyLoginMode()
  // 上次授权到一半被打断（例如系统浏览器打开后回来）：接着等那张票
  const stale = getPendingTicket()
  if (stale && Date.now() - Number(stale.at || 0) < 100000) startDingTalkWait()
  // 本地没票也别直接干等：先问服务端这台设备最近一次授权成没成（页面被回收重开的场景）
  else {
    if (stale) clearPendingTicket()
    setTimeout(() => { tryDeviceResume().catch(() => { /* 忽略 */ }) }, 500)
  }

  /* 从钉钉回到前台：先补探一次；两秒多还没拿到票，就认为人在钉钉里没点同意，
     收掉按钮的等待态并从顶部提示一句（不做常驻红框）。 */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    resumeDingTalkWait()
    if (!dtWaiting || dtDone) return
    clearTimeout(dtSettleTimer)
    dtSettleTimer = setTimeout(() => {
      if (dtDone || !dtWaiting) return
      giveUpDingTalkWait('钉钉里没有完成授权，可以再点一次')
    }, 2400)
  })
}

/** 登录页的静态信息：公司名 + 是否开放钉钉登录 */
async function refreshLoginMethods() {
  try {
    const m = await api('/api/auth/methods')
    const name = m?.companyName || m?.dingtalk?.tenantName
    if (name) $('login-company').textContent = name
    const canDing = Boolean(m?.dingtalk?.configured)
    dingTalkReady = canDing
    applyLoginMode()
  } catch {
    // 问不到也把「钉钉授权登录」留在首屏：第一次登录只有这条路能走，
    // 藏掉它等于把唯一入口也藏了（点下去会明确报连不上）。
    dingTalkReady = true
    applyLoginMode()
  }
}

/* ══════════════════════════════ 导航 */

function showScreen(name) {
  // 离开对话页就别再念了：用户已经在看别的列表，声音还在背后说话很怪
  if (name !== 'chat') { try { stopSpeech() } catch { /* ignore */ } }
  // 试听是把声音放出来了，人已经离开这一页就别继续念
  if (name !== 'voice') { try { stopPreview() } catch { /* ignore */ } }
  // 离开对话就把查找条收掉，回来是干净的一屏
  if (name !== 'chat' && FIND.open) { try { closeFind() } catch { /* ignore */ } }
  // 离开任务页就别再轮询了：没人看的页面不该继续吃请求
  if (name !== 'task') taskLiveStop()
  // 列表/对话页才需要盯任务状态；看别的页就先停
  if (name === 'list' || name === 'chat') sessWatchStart()
  // §242：会话页把列表和搜索画在一屏上，进来先对一次两态
  if (name === 'list') renderSearchPage()
  else sessWatchStop()
  for (const el of document.querySelectorAll('[data-screen]')) {
    el.hidden = el.dataset.screen !== name
  }
  // 消息页、登录页、二级页都把 Tab 栏让出去；列表页保留（看电脑画面也是整屏，不留 Tab 栏）
  document.body.dataset.view = name === 'chat' ? 'chat' : (name === 'login' || name === 'pw' || name === 'space' || name === 'voice' || name === 'view' || name === 'notice' || name === 'diag' || name === 'live' ? 'login' : 'list')
}

function go(tab) {
  // 多选只属于列表页：切走就收掉，别让别的 Tab 顶着一个"已选 n"的头
  if (tab !== 'list' && SEL.on) exitPick()
  S.tab = tab
  setCompact(false)
  showScreen(tab === 'chat' ? (S.view === 'chat' ? 'chat' : 'list') : tab)
  if (tab === 'me') renderMe()
}

/* 二级页「全部对话」：从抽屉的「全部」进，不占一级位置 */
function openSessionList() {
  drawerApi.close(false)
  S.view = 'list'
  history.replaceState({ t: 'list' }, '', location.pathname)
  go('chat')
}

/* 页头下那行状态（§259 从页头里搬出来）：有工作任务的会话显示任务状态，
   普通对话什么都不显示 —— 页头只有三件，状态单独占一行，没状态就连行都没有。 */
function syncChatState() {
  const sub = $('chat-sub')
  if (!sub) return
  const s = S.sessionId ? S.sessions.find((x) => x.id === S.sessionId) : null
  const raw = s ? (s.workTask?.status || '') : ''
  // 等确认这条不能被「正在跑」盖掉：它此刻要的是人一句话，不是进度（同 §286 列表那处）
  const st = raw === 'waiting_approval' ? 'waiting_approval' : (s && S.liveIds.has(s.id) ? 'running' : raw)
  sub.classList.remove('is-state', 'is-warn')
  if (SESSION_STATUS[st]) {
    sub.textContent = SESSION_STATUS[st]
    sub.hidden = false
    sub.classList.add('is-state')
  } else {
    sub.textContent = ''
    sub.hidden = true
  }
}

/** 页头标题：短标题居中（豆包那种气质），长到放不下就退成左对齐 + 省略号，
    否则它会顶到左边的图标上去 */
function setChatTitle(text) {
  const el = $('chat-title')
  if (!el) return
  el.textContent = String(text || '新对话')
  // §281 标题外面多了一层 .chat-title-wrap，is-long 仍要挂在 .bar-mid 上（对齐与让位都按它走）
  const mid = el.closest('.bar-mid')
  if (mid) mid.classList.remove('is-long')
  requestAnimationFrame(() => {
    if (!mid) return
    if (el.scrollWidth > el.clientWidth + 1) mid.classList.add('is-long')
  })
}

function openChat(sessionId, title, opts = {}) {
  // 用户从抽屉里点进来的场合，点的那一下已经自己关了；这里只在没关干净时兜一下。
  // keepDrawer：冷启动落到上次会话时不要顺手把抽屉关掉——用户可能刚拉开正在看。
  if (!opts.keepDrawer) drawerApi.close(false)
  // 离开旧会话前，先把没发出去的字存回它自己的草稿位
  const prevId = S.sessionId
  const prevText = $('input').value
  // 冷启动时输入框本来就是空的，别拿这个空值把「新对话」的草稿抹掉
  if (prevText.trim() || prevId) draftSave(prevId, prevText)
  S.sessionId = sessionId || null
  S.sessionTitle = title || ''
  // 记住最后一次真的打开过的会话：下次冷启动直接回到这一屏
  if (sessionId) { try { localStorage.setItem(LAST_SESSION_KEY, sessionId) } catch { /* 隐私模式忽略 */ } }
  // 从搜索正文命中点进来：这一轮加载完要停在那条消息上
  S.focus = opts.focusMessageId && sessionId ? { sessionId, id: String(opts.focusMessageId) } : null
  S.remoteRunId = null
  S.streaming = false
  /* §298 有别的会话还在跑：只把屏上这份解开，这一轮攒下的正文与过程留着，
     折回去接着长；没有在跑的才真正清空 */
  if (liveTurn) detachStreamView()
  else resetStreamView()
  /* §298 折回一条还在跑的会话：正文接回这一轮攒下的那份，发送键要变回停止键，
     停的还得是那一轮自己的请求 */
  if (liveTurn && (liveTurn.sessionId || null) === (S.sessionId || null) && (liveTurn.abort || liveTurn.remote)) {
    liveText = liveTurn.text || liveText
    S.streaming = true
    if (liveTurn.abort) S.abort = liveTurn.abort
    syncSend()
  }
  clearAttachments()
  // §212：这个会话没发出去的附件接回来
  void attachStripLoad(sessionId)
  clearInterval(S.pollTimer)
  S.pollTimer = 0
  S.view = 'chat'
  setChatTitle(title)
  syncChatState()
  $('msgs').innerHTML = ''
  // 换会话时这颗键一律先收起来，等真的翻上去了再出来
  if ($('to-bottom')) $('to-bottom').hidden = true
  // 换到哪个会话，就把那个会话自己的草稿铺回输入框
  $('input').value = draftTake(sessionId)
  // 本机没有就去服务端问一次：换过手机的人靠这一步把字找回来
  void draftPull(sessionId)
  S.ime = false
  // 换会话就把审批卡一起清掉，新会话的那次加载会自己把待审批拉回来
  setApprovals(sessionId || '', [])
  // 换会话就把分页游标清掉，别拿上一个会话的 before 去翻这个
  S.older = { hasMore: false, nextBefore: null, loading: false, sessionId: sessionId || null }
  clearTimeout(olderTipTimer)
  updateChatEmpty()
  go('chat')
  if (sessionId) {
    markSessionRead(sessionId)
    if (!opts.noPush) history.pushState({ t: 'chat', id: sessionId }, '', `#c=${encodeURIComponent(sessionId)}`)
    loadMessages(sessionId)
  } else {
    if (!opts.noPush) history.pushState({ t: 'chat', id: '' }, '', '#new')
  }
  autoGrow()
  syncModelChip()
  ensureCatalog().then(syncModelChip).catch(() => {})
  // 输入区三颗胶囊跟着会话走：位置/项目在列表里已有，技能模式要单独问一次
  refreshCaps()
  ensureDevices().catch(() => {})
  ensureSessionMode(sessionId).catch(() => {})
  /* 进对话页不抢焦点：跟豆包一致，落地就弹键盘很吵，点输入框再弹 */
}

function closeChat() {
  // 退回列表也把没发出去的字留在原会话的草稿位
  draftSave(S.sessionId, $('input').value)
  $('input').value = ''
  S.sessionId = null
  S.streaming = false
  S.remoteRunId = null
  S.focus = null
  S.view = 'list'
  // §298 退回列表时若还有一轮在跑：解绑就好，字留着，折回这条会话能接着长
  if (liveTurn) detachStreamView()
  else resetStreamView()
  clearAttachments()
  clearInterval(S.pollTimer)
  S.pollTimer = 0
  go('chat')
}

/** 冷启动要回到哪一屏：上次打开过、且这次列表里还在的那个会话；没有就开一个新对话 */
const LAST_SESSION_KEY = 'eab.shell.last'
function lastSessionId() {
  try {
    const id = localStorage.getItem(LAST_SESSION_KEY) || ''
    if (!id) return ''
    return S.sessions.some((s) => s.id === id) ? id : ''
  } catch { return '' }
}

function landOnChat(fallbackSessionId = '', preferHash = false) {
  // 地址栏已经指着某条会话（#c=xxx）时以它为准：刷新/重进都该回到这一屏，
  // 而不是被"上次打开过的那条"换成另一屏
  const hashId = preferHash && !fallbackSessionId ? (() => {
    const m = /^#c=(.+)$/.exec(location.hash)
    return m ? decodeURIComponent(m[1]) : ''
  })() : ''
  const id = fallbackSessionId || hashId || lastSessionId()
  if (!id) { openChat(null, '', { keepDrawer: true }); return }
  const hit = S.sessions.find((s) => s.id === id)
  openChat(id, hit?.title || '', { keepDrawer: true })
}

/* ══════════════════════════════ 会话列表 */

/* ══════════════════════════════ §170 本地镜像（M1）

   会话列表和「最近看过」的消息落 IndexedDB：进页面先画本地那份，一个网络往返都不等；
   网络回来只在真变了的时候校正一屏。按账号分区，退出登录整库清掉。 */

const MIRROR_DB = 'eab-mirror'
const MIRROR_KEEP = 24          // 最多留 24 个会话的消息，超了从最旧的开始删
/** §216 字节预算：本机这份缓存最多占多少。手机存储紧，条数限制挡不住长会话 + 附件 */
const MIRROR_BUDGET = 120 * 1024 * 1024
const mirrorBudget = () => Number(localStorage.getItem('eab.mirror.budget') || 0) || MIRROR_BUDGET
const mirrorStat = { sessionsHit: 0, sessionsMiss: 0, msgHit: 0, msgMiss: 0 }
let mirrorHandles = null        // Promise<IDBDatabase|null>
let mirrorOrder = null          // 消息缓存的淘汰顺序（按账号）
let mirrorOrderOf = ''

function mirrorOpen() {
  if (mirrorHandles) return mirrorHandles
  mirrorHandles = new Promise((resolve) => {
    let req = null
    try { req = indexedDB.open(MIRROR_DB, 3) } catch { resolve(null); return }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv')
      if (!db.objectStoreNames.contains('msg')) db.createObjectStore('msg')
      // §200 M2：写队列。会话的删除/改名/置顶/归档先在本地生效，联网后按顺序推给服务端
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
      // §211 附件离线：断网时选的图和文件先落在本机，补传成功后立刻删掉，不留垃圾
      if (!db.objectStoreNames.contains('blob')) db.createObjectStore('blob')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => resolve(null)
    req.onblocked = () => resolve(null)
  })
  return mirrorHandles
}

/**
 * 分区键跟着「人 + 这台服务」走。
 * §299：以前跟 token 走，重新登录一次 token 就换一张，本机这份数据全变成"别人的"看不见了 ——
 * 服务器一掉线，重新登过录的人只剩空屏。人还是这个人、服务还是这台服务，数据就该还在。
 * 没有身份（还没登录过）才退回按凭据分，保证"下一个人拿不到上一个人的东西"。
 */
function mirrorHost() {
  try { return new URL(API_BASE).host } catch { return String(API_BASE || '').replace(/^https?:\/\//, '').split('/')[0] }
}
function mirrorMe() {
  const who = getPerson()
  const uid = who && (who.id || who.userId || '')
  if (uid) return 'u:' + String(uid) + '@' + mirrorHost()
  return legacyMirrorMe()
}
/** 老键（按凭据分）：只用来把上一版留下的那份数据搬过来 */
function legacyMirrorMe() {
  const token = getToken()
  return token ? 't:' + token.length + ':' + token.slice(-16) : ''
}

/**
 * §299 换过键就搬一次家：老键里有、新键里还没有，就整份接过来（会话列表、正文、待发、翻页游标）。
 * 搬完不删老的：万一某个版本回退，还认得出原来那份；它不会再被写，占的那点空间下次腾地方时自然清掉。
 */
async function mirrorAdopt() {
  const me = mirrorMe()
  const old = legacyMirrorMe()
  if (!me || !old || me === old || !me.startsWith('u:')) return 0
  const have = await mirrorDo('kv', 'readonly', (s) => s.get('sessions:' + me))
  if (Array.isArray(have) && have.length) return 0
  const list = await mirrorDo('kv', 'readonly', (s) => s.get('sessions:' + old))
  if (!Array.isArray(list) || !list.length) return 0
  await mirrorDo('kv', 'readwrite', (s) => s.put(list, 'sessions:' + me))
  const order = []
  for (const row of list) {
    const sid = row && row.id
    if (!sid) continue
    const msgs = await mirrorDo('msg', 'readonly', (s) => s.get(old + ':' + sid))
    if (Array.isArray(msgs) && msgs.length) {
      await mirrorDo('msg', 'readwrite', (s) => s.put(msgs, me + ':' + sid))
      order.push(me + ':' + sid)
    }
    const pend = await mirrorDo('kv', 'readonly', (s) => s.get('pending:' + old + ':' + sid))
    if (Array.isArray(pend) && pend.length) await mirrorDo('kv', 'readwrite', (s) => s.put(pend, 'pending:' + me + ':' + sid))
    const older = await mirrorDo('kv', 'readonly', (s) => s.get('older:' + old + ':' + sid))
    if (older) await mirrorDo('kv', 'readwrite', (s) => s.put(older, 'older:' + me + ':' + sid))
  }
  if (order.length) {
    mirrorOrder = order
    mirrorOrderOf = me
    await mirrorDo('kv', 'readwrite', (s) => s.put(order, 'order:' + me))
  }
  return list.length
}

/**
 * §301 本机只存「用户真看过的」：打开会话时那一屏、往上翻的每一页、发完一轮的收尾。
 * 不在后台替他把整份历史同步下来 —— 没看过的会话，断网点进去本来就是空的（会说清楚还没存到本机）。
 */
async function mirrorRefresh(sessionId) {
  if (!sessionId || !getToken() || !mirrorMe()) return 0
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=30`)
    const rows = Array.isArray(data?.messages) ? data.messages : []
    if (rows.length) {
      const keep = (await mirrorMessages(sessionId)) || []
      const got = new Set(rows.map((r) => r && r.id))
      await mirrorSaveMessages(sessionId, keep.filter((r) => r && !got.has(r.id)).concat(rows))
    }
    return rows.length
  } catch { return 0 }
}

/** 写满这一类错误：只有它值得"腾地方再写一遍"，别的错了就错了 */
const isQuota = (e) => String(e?.name || '') === 'QuotaExceededError'

// 拿不到库、拿不到事务，一律当"没有本地数据"：镜像永远不能挡住主流程
// retried：写满后的第二遍，只允许重试一次（否则库真满时会来回死循环）
async function mirrorDo(store, mode, run, retried) {
  const db = await mirrorOpen()
  if (!db) return null
  return new Promise((resolve) => {
    let tx = null
    try { tx = db.transaction(store, mode) } catch { resolve(null); return }
    let req = null
    try { req = run(tx.objectStore(store)) } catch (e) {
      // 有的内核是同步抛出来的，跟异步那条走同一套自救
      if (isQuota(e) && mode === 'readwrite' && !retried) {
        void (async () => { await mirrorTrim(true); resolve(await mirrorDo(store, mode, run, true)) })()
        return
      }
      resolve(null); return
    }
    if (!req) { resolve(null); return }
    req.onsuccess = () => resolve(req.result == null ? null : req.result)
    // §216 写满了一次不是终点：先腾地方再写第二遍，第二遍还不行就当没写（镜像永远不挡主流程）
    req.onerror = async (ev) => {
      if (isQuota(ev?.target?.error) && mode === 'readwrite' && !retried) {
        await mirrorTrim(true)
        resolve(await mirrorDo(store, mode, run, true))
        return
      }
      resolve(null)
    }
  })
}

/** §216 请系统别在空间紧的时候清掉这份缓存：能拿到就持久化，拿不到就算了（不提示、不挡流程） */
async function mirrorPersist() {
  try { return (await navigator.storage?.persist?.()) === true } catch { return false }
}

/** 本机占了多少：浏览器给的估计值，O(1)，不去扫库 */
async function mirrorUsage() {
  try {
    const est = await navigator.storage?.estimate?.()
    return { usage: Number(est?.usage) || 0, quota: Number(est?.quota) || 0 }
  } catch { return { usage: 0, quota: 0 } }
}

/**
 * §216 超预算就从最旧的会话开始丢正文缓存：下次进来再拉一遍，也不要把库写满。
 * 待发队列（outbox）、没发出去的那几条（pending）、附件条（strip）一律不碰；
 * 丢完正文顺带回收没人引用的原件（被 pending/strip 引着的会留下）。
 * force = 写满时的自救：不看预算，直接腾一半。
 */
async function mirrorTrim(force = false) {
  const me = mirrorMe()
  if (!me) return 0
  if (!force && (await mirrorUsage()).usage <= mirrorBudget()) return 0
  if (mirrorOrderOf !== me) { mirrorOrder = null; mirrorOrderOf = me }
  if (!mirrorOrder) {
    const saved = await mirrorDo('kv', 'readonly', (s) => s.get('order:' + me))
    mirrorOrder = Array.isArray(saved) ? saved.slice() : []
  }
  // 留最近两个：正在看的那一屏不能被自己清掉；一次最多丢一半，别把整库清空
  const maxDrop = Math.max(1, Math.ceil(mirrorOrder.length / 2))
  let dropped = 0
  while (mirrorOrder.length > 2 && dropped < maxDrop) {
    const key = mirrorOrder.shift()
    await mirrorDo('msg', 'readwrite', (s) => s.delete(key))
    dropped += 1
  }
  if (dropped) {
    await mirrorDo('kv', 'readwrite', (s) => s.put(mirrorOrder, 'order:' + me))
    localIdx = null
    await attachGc()
  }
  return dropped
}

async function mirrorSessions() {
  const me = mirrorMe()
  if (!me) return null
  const rows = await mirrorDo('kv', 'readonly', (s) => s.get('sessions:' + me))
  return Array.isArray(rows) && rows.length ? rows : null
}

async function mirrorSaveSessions(rows) {
  const me = mirrorMe()
  if (!me || !Array.isArray(rows) || !rows.length) return
  await mirrorDo('kv', 'readwrite', (s) => s.put(rows, 'sessions:' + me))
}

/** §206：本地刚改的字段立刻落到镜像里 —— 重载时缓存就是最新的，不用等同步回来 */
async function mirrorPatchSession(id, patch) {
  if (!id || !patch) return
  const rows = await mirrorSessions()
  if (!rows) return
  const row = rows.find((x) => x.id === id)
  if (!row) return
  let changed = false
  for (const k of Object.keys(patch)) {
    const v = patch[k] === undefined ? null : patch[k]
    if (row[k] !== v) { row[k] = v; changed = true }
  }
  if (changed) await mirrorSaveSessions(rows)
}
async function mirrorMessages(sessionId) {
  const me = mirrorMe()
  if (!me || !sessionId) return null
  const rows = await mirrorDo('msg', 'readonly', (s) => s.get(me + ':' + sessionId))
  return Array.isArray(rows) && rows.length ? rows : null
}

async function mirrorSaveMessages(sessionId, rows) {
  const me = mirrorMe()
  if (!me || !sessionId || !Array.isArray(rows) || !rows.length) return
  const key = me + ':' + sessionId
  await mirrorDo('msg', 'readwrite', (s) => s.put(rows, key))
  localIdx = null   // §205 缓存变了，搜索索引跟着作废（下次搜索重建）
  if (mirrorOrderOf !== me) { mirrorOrder = null; mirrorOrderOf = me }
  if (!mirrorOrder) {
    const saved = await mirrorDo('kv', 'readonly', (s) => s.get('order:' + me))
    mirrorOrder = Array.isArray(saved) ? saved.filter((k) => k !== key) : []
  }
  mirrorOrder.push(key)
  while (mirrorOrder.length > MIRROR_KEEP) {
    const drop = mirrorOrder.shift()
    await mirrorDo('msg', 'readwrite', (s) => s.delete(drop))
  }
  await mirrorDo('kv', 'readwrite', (s) => s.put(mirrorOrder, 'order:' + me))
}

/* §206：本地改了一条消息的状态（评价、举报）就把缓存那份一起改掉。
   不然下次进来走的是"服务端说没变、直接用缓存"这条路，屏上还是改之前的样子。 */
async function patchMirrorMessage(sessionId, id, patch) {
  if (!sessionId || !id) return
  const rows = await mirrorMessages(sessionId)
  if (!rows) return
  let hit = false
  for (const row of rows) {
    if (row && row.id === id) { Object.assign(row, patch); hit = true; break }
  }
  if (hit) await mirrorSaveMessages(sessionId, rows)
}

/* §204 还没送到服务端的那几条单独存一份：服务端那份缓存是按服务端返回整份覆盖写的，
   混在一起会被下一次拉取冲掉。键按会话分，换账号天然隔离。 */
const pendingOf = (me, sid) => 'pending:' + me + ':' + sid

async function pendingRows(sid) {
  const me = mirrorMe()
  if (!me || !sid) return []
  const rows = await mirrorDo('kv', 'readonly', (s) => s.get(pendingOf(me, sid)))
  return Array.isArray(rows) ? rows : []
}

async function pendingSave(sid, rows) {
  const me = mirrorMe()
  if (!me || !sid) return
  await mirrorDo('kv', 'readwrite', (s) => s.put(Array.isArray(rows) ? rows : [], pendingOf(me, sid)))
}

async function pendingAdd(sid, row) {
  const rows = (await pendingRows(sid)).filter((r) => r && r.cid !== row.cid)
  rows.push(row)
  await pendingSave(sid, rows)
}

async function pendingDrop(sid, cid) {
  const rows = (await pendingRows(sid)).filter((r) => r && r.cid !== cid)
  await pendingSave(sid, rows)
}

async function pendingMark(sid, cid, state) {
  const rows = await pendingRows(sid)
  for (const r of rows) if (r && r.cid === cid) r.pending = state
  await pendingSave(sid, rows)
}

// 退出登录、换账号：整库清空，不把上一个人的对话留给下一个人
async function mirrorClear() {
  const db = await mirrorOpen()
  mirrorOrder = null
  mirrorOrderOf = ''
  S.pending = {}
  S.attachments = []
  // 库要清空了：搜索索引、增量记账、"这条会话变了"这类内存态一起作废，
  // 否则下一个人进来会拿到上一个人的命中，或者以为"服务端什么都没变"
  localIdx = null
  syncDirty = { sessions: new Set(), messages: new Set(), all: false }
  if (!db) return
  for (const name of ['kv', 'msg', 'outbox', 'blob']) {
    try { db.transaction(name, 'readwrite').objectStore(name).clear() } catch { /* 库还没建 */ }
  }
}


/* ══════════════════════════════ §200 M2 写队列（outbox）

   会话的删除、改名、置顶、归档先在本地落定，再把动作排进队列；联网（或回到前台）按顺序推给服务端。
   弱网下点删除就是立刻消失，不再等一个往返；服务端那一步失败也不会把已经删掉的对话又摆回来。
   冲突按"最后一次操作赢"：本地有未推完的动作时，服务端那份要用本地的值盖一下。 */

const OUTBOX_OPS = { del: 1, ren: 1, pin: 1, arc: 1, send: 1 }
let outboxBusy = false
// 正在往外推的那条消息：推一半时人点撤回，撤不了，如实告诉他
let outboxSending = ''

async function outboxAdd(op, sid, payload) {
  const me = mirrorMe()
  if (!me || !sid || !OUTBOX_OPS[op]) return
  const at = Date.now()
  // 发消息不占"会话动作"的位子：S.pending 只表示列表上还没推完的改动
  if (op !== 'send') {
    S.pending = { ...(S.pending || {}), [sid]: { ...((S.pending || {})[sid] || {}), [op]: payload || {}, at } }
  }
  await mirrorDo('outbox', 'readwrite', (st) => st.add({ me, op, sid, payload: payload || {}, at, tries: 0 }))
}

async function outboxRows() {
  const me = mirrorMe()
  if (!me) return []
  const rows = await mirrorDo('outbox', 'readonly', (st) => st.getAll())
  return (Array.isArray(rows) ? rows : []).filter((r) => r && r.me === me).sort((a, b) => a.seq - b.seq)
}

// 把队列读回内存：首屏就要带上本地的改动，不能等网络那份回来才想起"这条我删过"
async function outboxLoad() {
  const rows = await outboxRows()
  const map = {}
  for (const r of rows) {
    if (r.op === 'send') continue
    map[r.sid] = { ...(map[r.sid] || {}), [r.op]: r.payload || {}, at: r.at }
  }
  S.pending = map
  return rows.length
}

function outboxCount() { return Object.keys(S.pending || {}).length }

/** 本地还有没推完的动作时，服务端那份要用本地值盖一下 */
function applyPending(rows) {
  const pend = S.pending || {}
  if (!Object.keys(pend).length) return rows
  const out = []
  for (const r of rows) {
    const p = r && pend[r.id]
    if (!p) { out.push(r); continue }
    if (p.del) continue
    const next = { ...r }
    if (p.ren && p.ren.title) next.title = p.ren.title
    if (p.pin) next.pinnedAt = p.pin.pinned ? (r.pinnedAt || new Date(p.at || Date.now()).toISOString()) : null
    if (p.arc) next.archivedAt = p.arc.archived ? (r.archivedAt || new Date(p.at || Date.now()).toISOString()) : null
    out.push(next)
  }
  return out
}

function outboxPush(t) {
  const base = '/api/chat/sessions/' + encodeURIComponent(t.sid)
  const json = { 'content-type': 'application/json' }
  if (t.op === 'send') return pushQueuedTurn(t)
  if (t.op === 'del') return api(base, { method: 'DELETE' })
  if (t.op === 'ren') return api(base, { method: 'PATCH', headers: json, body: JSON.stringify({ title: String((t.payload || {}).title || '') }) })
  if (t.op === 'pin') return api(base + '/pin', { method: 'PATCH', headers: json, body: JSON.stringify({ pinned: Boolean((t.payload || {}).pinned) }) })
  if (t.op === 'arc') return api(base + '/archive', { method: 'POST', headers: json, body: JSON.stringify({ archived: Boolean((t.payload || {}).archived) }) })
  return Promise.resolve()
}

/* 补发一条离线消息。
   先对账：上一次可能已经把消息送到服务端了、只是回包丢了 —— 这条 id 在消息里就不再发，
   否则会多出一条一样的提问。确认没送到才真正 POST，stream 读完把这一轮跑完，
   过程中不碰屏上的东西，答案由随后的静默刷新带回。 */
async function pushQueuedTurn(t) {
  const p = t.payload || {}
  const sid = String(p.sessionId || t.sid || '')
  const cid = String(p.clientMessageId || '')
  if (!sid || !cid) throw Object.assign(new Error('queued turn malformed'), { status: 400 })
  // 排进队列时没网，附件也没上服务端：补发前先传上去（传过的不重传）
  if (Array.isArray(p.attachments) && p.attachments.length) await ensureAttachmentsUploaded(p.attachments)
  const seen = await api('/api/chat/sessions/' + encodeURIComponent(sid) + '/messages?limit=30')
  const rows = Array.isArray(seen?.messages) ? seen.messages : []
  if (rows.some((m) => m && m.id === cid)) return 'dup'
  const res = await fetch(withAs('/api/chat/messages'), {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ ...p, sessionId: sid, stream: true }),
  })
  if (!res.ok || !(res.headers.get('content-type') || '').includes('text/event-stream')) {
    const raw = await res.text().catch(() => '')
    let message = '补发失败'
    try { const body = raw ? JSON.parse(raw) : null; message = body?.error?.message || body?.message || message } catch { /* 非 JSON */ }
    throw Object.assign(new Error(message), { status: res.status })
  }
  await readSse(res, () => {})
  if (Array.isArray(p.attachments) && p.attachments.length) void attachRelease(p.attachments)
}

async function outboxFlush() {
  if (outboxBusy || !getToken()) return
  const rows = await outboxRows()
  if (!rows.length) return
  // 补发消息要等一整轮回答跑完，排最后：别让改名、置顶、删除陪着一起等
  const ordered = rows.filter((r) => r.op !== 'send').concat(rows.filter((r) => r.op === 'send'))
  outboxBusy = true
  let pushed = 0
  const sentSids = new Set()
  try {
    for (const t of ordered) {
      outboxSending = t.op === 'send' ? String((t.payload || {}).clientMessageId || '') : ''
      try {
        // 排队的这一会儿人可能已经把它撤了：队列里没了就别再发出去
        if (t.op === 'send' && !(await outboxHasSeq(t.seq))) continue
        await outboxPush(t)
        await mirrorDo('outbox', 'readwrite', (st) => st.delete(t.seq))
        pushed += 1
        if (t.op === 'send') {
          const cid = String((t.payload || {}).clientMessageId || '')
          await pendingDrop(t.sid, cid)
          sentSids.add(t.sid)
        }
      } catch (err) {
        const status = Number(err && err.status) || 0
        // 这条会话在服务端已经不在了：动作的目的算达成，别堵住后面
        if (status === 404 || status === 410) {
          await mirrorDo('outbox', 'readwrite', (st) => st.delete(t.seq))
          // 会话在服务端已经没了：这条发不出去，得让人当面看见，不能永远挂着「待发送」
          if (t.op === 'send') {
            const cidGone = String((t.payload || {}).clientMessageId || '')
            await pendingMark(t.sid, cidGone, 'fail')
            markPendingByCid(t.sid, cidGone, 'fail')
          }
          continue
        }
        // 网络断了 / 服务端临时故障 / 删除推不上去：都原样留着，下次联网接着推
        if (!status || status >= 500 || status === 429 || t.op === 'del') break
        // 别的 4xx（没权限、参数不对）：这条推不动了，丢掉，别把整队卡死
        await mirrorDo('outbox', 'readwrite', (st) => st.delete(t.seq))
        // 消息补发被服务端拒了：不留着反复试，但屏上那条要改成"发送失败"，不能装作还在排队
        if (t.op === 'send') {
          const cid = String((t.payload || {}).clientMessageId || '')
          await pendingMark(t.sid, cid, 'fail')
          markPendingByCid(t.sid, cid, 'fail')
        }
      }
    }
  } finally {
    outboxBusy = false
    outboxSending = ''
    await outboxLoad()
    // 推完再跟服务端对一次：顺序、别人改过的东西都以服务端为准（本地还没推的仍会盖回去）
    if (pushed) { try { await loadSessions({ quiet: true }) } catch { /* 校正失败不影响本地 */ } }
    // 正在看的会话补发完了：把那一轮真实的消息与回答取回来
    if (sentSids.size && S.sessionId && sentSids.has(S.sessionId)) {
      try { await loadMessages(S.sessionId) } catch { /* 取不回来就等下次进页面 */ }
    }
  }
}

// 本地删掉一条：列表、归档、缓存一起清，别让下一次冷启动又把它端上来
async function mirrorDropSession(id) {
  const me = mirrorMe()
  if (!me || !id) return
  const rows = await mirrorDo('kv', 'readonly', (st) => st.get('sessions:' + me))
  if (Array.isArray(rows)) {
    const next = rows.filter((r) => r && r.id !== id)
    await mirrorDo('kv', 'readwrite', (st) => st.put(next, 'sessions:' + me))
  }
  await mirrorDo('msg', 'readwrite', (st) => st.delete(me + ':' + id))
  await mirrorDo('kv', 'readwrite', (st) => st.delete('older:' + me + ':' + id))
}

function dropSessionLocal(id) {
  if (!id) return
  S.sessions = (S.sessions || []).filter((x) => x.id !== id)
  S.archived = (S.archived || []).filter((x) => x.id !== id)
  renderSessions()
  syncArchivedRow()
  void mirrorDropSession(id)
}

// 置顶排在最前：本地改完立刻重排，不等服务端那份回来
function reorderPinned() {
  const pinOf = (s) => { const t = Date.parse(s && s.pinnedAt) || 0; return t }
  const pins = (S.sessions || []).filter((s) => pinOf(s) > 0).sort((a, b) => pinOf(b) - pinOf(a))
  const rest = (S.sessions || []).filter((s) => !(pinOf(s) > 0))
  S.sessions = pins.concat(rest)
}

/* §302 网回来了自己接上。
   断网时看的是本机那份，网一通不能还停在那份上：列表要自己对齐，正看的那一屏要自己补最新，
   "还没存到本机"那张卡要自己散掉 —— 不该为了看一条新消息去杀一次 App。
   只在人本来就贴着最新那一屏时补；正往上翻旧记录的人不打断，下次进来再对。 */
let netResumeTimer = 0
let netResumeBusy = false

function netResumeSoon(ms = 700) {
  clearTimeout(netResumeTimer)
  // 刚连上那一瞬，系统给的是一条"有网"的信号，不代表真能出网：缓一下再试
  netResumeTimer = setTimeout(() => { void netResume() }, ms)
}

async function netResume() {
  netResumeTimer = 0
  if (netResumeBusy || navigator.onLine === false || !getToken()) return
  // 人在哪一屏由 body 上的标记说了算：S.view 是"上次进过对话"，切回列表不会改它
  const sid = document.body.dataset.view === 'chat' ? S.sessionId : ''
  // 正在生成的那一屏自己会流，别拿一次整页重画去抢它
  if (sid && S.streaming) return
  netResumeBusy = true
  try {
    if (!sid) {
      // 列表屏：安静对一次，不铺骨架、不动位置。断网期间"变了没"根本问不到，所以直接整份拉
      await loadSessions({ quiet: true, force: true })
      return
    }
    // 空的（断网没存过）或人正贴着底：都说明"他就在最新这儿"，补一份最新的
    if (S.offlineMiss === sid || atBottom()) {
      if (S.offlineMiss === sid) S.offlineMiss = ''
      await loadMessages(sid, { force: true })
    }
  } catch { /* 补不上就保持现状：下一次联网、下一次进来还会再对 */ } finally { netResumeBusy = false }
}

// 断网回来的第一件事就是把积压的动作推掉；人还在用，推完再静默对一次
window.addEventListener('online', () => {
  void attachFlushOffline()
  void outboxFlush()
  netResumeSoon()
})
// 这一屏到底是哪一份：id、时间、正文、动作状态都没动，就不值得再排一次版
// （时间要算进去：服务端把时间改正了，正文一个字没变，那一屏的时间行也得跟着重排）
function rowsKey(rows) {
  let key = ''
  for (const row of rows) {
    key += (row?.id || '') + ':' + (row?.createdAt || '') + ':' + (row?.feedback?.rating || '')
      + ':' + (row?.reported === true ? 'r' : '') + ':' + String(row?.text ?? '') + '|'
  }
  return key
}

try { window.__eabMirror = { stat: mirrorStat, sessions: mirrorSessions, messages: mirrorMessages, saveMessages: mirrorSaveMessages, saveSessions: mirrorSaveSessions, clear: mirrorClear, rowsKey, me: mirrorMe, legacyMe: legacyMirrorMe, adopt: mirrorAdopt, refresh: mirrorRefresh } } catch { /* 非浏览器环境 */ }

/* ══════════════════════════════ §206 M3 增量同步

   以前进页面就整份拉列表、进每个会话就整份拉 30 条正文，哪怕一个字都没变。
   现在记住服务端变更日志的游标（seq），隔一会儿问一句"这之后变了什么"：
   没变就什么都不拉，本地那份直接用。

   - 只认 id：哪几个会话、哪几个会话的正文变了；正文仍由原来那两条接口给，
     数据形状、渲染路径、缓存写法一概不变，改的只是"要不要去要"。
   - 游标太旧（日志被裁）时服务端让整份重来：正文缓存一起作废，回到老路。
   - 本地删掉的东西不会被拉回来：镜像里那条已经没了，"它变了"只会让列表再问一次。 */

let syncDirty = { sessions: new Set(), messages: new Set(), all: false }
let syncBusy = false

const syncKeyOf = (me) => 'sync:' + me

async function syncCursorRead() {
  const me = mirrorMe()
  if (!me) return null
  const row = await mirrorDo('kv', 'readonly', (st) => st.get(syncKeyOf(me)))
  const seq = Number(row && row.seq)
  return Number.isFinite(seq) && seq >= 0 ? seq : null
}

async function syncCursorWrite(seq) {
  const me = mirrorMe()
  if (!me) return
  await mirrorDo('kv', 'readwrite', (st) => st.put({ seq: Math.max(0, Math.floor(seq || 0)), at: Date.now() }, syncKeyOf(me)))
}

/* §218：增量游标是落盘的，但"哪条会话变了"原来只在内存里。游标已经推过去、
   还没把新消息拉进镜像就被杀进程/刷新，下次进来会看到一个"服务端说没变"的旧屏，
   而且再也补不回来。记账跟着游标一起落盘，冷启动先接回来。 */
const syncDirtyKey = (me) => 'dirty:' + me

async function syncDirtySave() {
  const me = mirrorMe()
  if (!me) return
  if (!syncDirty.all && !syncDirty.sessions.size && !syncDirty.messages.size) {
    await mirrorDo('kv', 'readwrite', (st) => st.delete(syncDirtyKey(me)))
    return
  }
  await mirrorDo('kv', 'readwrite', (st) => st.put({
    sessions: [...syncDirty.sessions],
    messages: [...syncDirty.messages],
    all: syncDirty.all,
    at: Date.now(),
  }, syncDirtyKey(me)))
}

async function syncDirtyLoad() {
  const me = mirrorMe()
  if (!me) return
  const row = await mirrorDo('kv', 'readonly', (st) => st.get(syncDirtyKey(me)))
  if (!row) return
  if (row.all) syncDirty.all = true
  for (const sid of row.sessions || []) if (sid) syncDirty.sessions.add(String(sid))
  for (const sid of row.messages || []) if (sid) syncDirty.messages.add(String(sid))
}

/** 变更都吃进镜像了：这时候才把游标推到服务端最新的位置 */
/** 兜底：变更都消化完了就把攒着的位置坐实（正常情况下 syncTick 落盘时已经推过了） */
async function syncSettle() {
  if (syncDirty.all || syncDirty.sessions.size || syncDirty.messages.size) { await syncDirtySave(); return }
  if (syncPendingCursor != null) {
    const seq = syncPendingCursor
    syncPendingCursor = null
    await syncCursorWrite(seq)
  }
  await syncDirtySave()
}

// 整份重来：正文缓存全作废（游标断档时用，宁可多拉一次也不给一份"看起来没变"的假结论）
async function mirrorResetMessages() {
  const db = await mirrorOpen()
  const me = mirrorMe()
  mirrorOrder = null
  mirrorOrderOf = ''
  localIdx = null
  if (!db || !me) return
  try { db.transaction('msg', 'readwrite').objectStore('msg').clear() } catch { /* 库还没建 */ }
  await mirrorDo('kv', 'readwrite', (st) => st.delete('order:' + me))
}

/** 问一次"变了什么"。返回 true 表示问到了变更（调用方该重画） */
/* 还没吃进镜像的服务端位置：问出来先攒着，谁把变更拉进镜像了谁负责推 */
let syncPendingCursor = null

async function syncTick() {
  if (!getToken() || syncBusy) return false
  syncBusy = true
  try {
    let got = false
    let head = null
    // 最多翻 5 页：真欠了几千条，那是很久没开过 App，慢一点无妨
    for (let i = 0; i < 5; i += 1) {
      const since = i === 0 ? await syncCursorRead() : head
      let data = null
      try { data = await api('/api/chat/sync' + (since == null ? '' : '?since=' + since)) } catch { return got }
      if (data && data.reset) {
        syncDirty.all = true
        await mirrorResetMessages()
        syncPendingCursor = null
        await syncCursorWrite(Number(data.cursor) || 0)
        await syncDirtySave()
        return true
      }
      for (const sid of (data && data.sessions) || []) if (sid) { syncDirty.sessions.add(String(sid)); got = true }
      for (const sid of (data && data.messages) || []) if (sid) { syncDirty.messages.add(String(sid)); got = true }
      head = Number(data && data.cursor) || 0
      if (!(data && data.hasMore)) break
    }
    if (got) {
      // §218 的账现在会落盘（dirty:<账号>），所以顺序该是"先记账、再推游标"：
      // 账在盘上，游标走到哪都不丢东西，下次冷启动 syncDirtyLoad 还会把欠的补回来。
      // 反过来（只攒着不推）会让基线那一趟永远推不动游标——每次进列表都当成"全变了"，
      // 列表白拉一遍，省下来的那趟网络又还回去了。
      await syncDirtySave()
      if (head != null) { await syncCursorWrite(head); syncPendingCursor = null }
    } else if (head != null) {
      await syncCursorWrite(head)
      syncPendingCursor = null
    }
    return got
  } finally { syncBusy = false }
}

// 翻更早的游标：跳过网络那一趟时，往上滑还得接得上上次停的位置
const olderKeyOf = (me, sid) => 'older:' + me + ':' + sid

async function olderSave(sid, older) {
  const me = mirrorMe()
  if (!me || !sid) return
  await mirrorDo('kv', 'readwrite', (st) => st.put({
    hasMore: Boolean(older && older.hasMore),
    nextBefore: (older && older.nextBefore) || null,
  }, olderKeyOf(me, sid)))
}

async function olderRestore(sid) {
  const me = mirrorMe()
  if (!me || !sid) return
  const row = await mirrorDo('kv', 'readonly', (st) => st.get(olderKeyOf(me, sid)))
  S.older = {
    hasMore: Boolean(row && row.hasMore),
    nextBefore: (row && row.nextBefore) || null,
    loading: false,
    empty: false,
    sessionId: sid,
  }
}

/** 这一页生命里是否已经拿到过服务端那份列表。
    本地镜像铺得快，增量基线却是空的：不认这个标记，冷启动那一屏就永远是旧标题。 */
let sessFresh = false
async function loadSessions(opts = {}) {
  const quiet = opts.quiet === true
  // force：绕开下面的增量短路，整份拉一次。任务状态推进不写会话行，
  // 增量日志永远是「没变」，靠它判断就会一直显示「进行中」
  const force = opts.force === true
  // 没凭据就不发请求：登录页、从钉钉刚回来的那一瞬都不该去打服务端
  if (!getToken()) return
  const list = $('session-list')
  // 铺骨架占住五行高度，别让用户对着白屏等。先等本地那份一下（140ms）：
  // 热启动几十毫秒就有数据，骨架连一帧都不该出现；首装开库慢，140ms 后照样铺上。
  // 定时器必须在读镜像之前挂：读库本身可能就要几百毫秒，挂在后面会把它一起推后。
  const needsSkeleton = () => !quiet && !S.sessions.length
    && !list.querySelector('.session') && !list.querySelector('.grp-title')
  if (needsSkeleton()) {
    setTimeout(() => { if (needsSkeleton()) list.innerHTML = skeletonSessions(5) }, 140)
  }
  // §170：手上还没有列表就先问本地要一份，有就直接画——这一屏不等网络
  if (!S.sessions.length) {
    const cached = await mirrorSessions()
    if (cached) {
      mirrorStat.sessionsHit += 1
      applySessionRows(cached, { fromCache: true })
      // 本地这一份就位：有上次的会话顺手落到那一屏，不等网络（换页/刷新时不会被抢走）
      // 地址栏指着某条会话就落那条（刷新会话页要回到原来那屏，不能变成新对话）
      if (!S.sessionId) landOnChat('', true)
    } else mirrorStat.sessionsMiss += 1
  }

  // 抽屉「最近」也吃这份数据：标一下在拉，抽屉就铺骨架而不是空一块
  if (!quiet) {
    S.sessionsLoading = true
    drawerApi.refresh?.()
  }
  // 先知道哪些会话真的在跑，列表上的"进行中"才不会骗人
  await loadActiveRuns()
  // §206：先问一句"变了没"。没变就不拉列表 —— 手上这份就是最新的
  await syncTick()
  if (!force && sessFresh && S.sessions.length && !syncDirty.all && !syncDirty.sessions.size) {
    if (!quiet) { S.sessionsLoading = false; drawerApi.refresh?.() }
    refreshCaps()
    return
  }
  try {
    const data = await api('/api/chat/sessions')
    const all = Array.isArray(data?.sessions) ? data.sessions : []
    sessFresh = true
    // 这一份记到本地：下次冷启动直接拿它铺屏，不用等网络
    await mirrorSaveSessions(all)
    // §301 正文不预取：谁点进去看，谁的才存本机（列表本身要留，否则离线一片空白）
    // 列表已经对齐到最新：欠的会话变更记账清掉
    syncDirty.sessions.clear()
    syncDirty.all = false
    void syncSettle()
    // 跟手上那份一模一样就一个字都不动，别为了"刷新"去重排一屏
    if (S.sessions.length && sessionFp(all) === S.sessFp) {
      // 内容没变，但胶囊（位置/项目）可能被别人在桌面端改过，单独对一遍
      refreshCaps()
      $('notice').hidden = true
      return
    }
    applySessionRows(all)
  } catch (err) {
    // 会话失效：直接回登录页，别在列表页留一块"还没有登录"的死界面
    if (err.status === 401) {
      // 这条 401 是对着旧凭据（或压根没凭据）回来的，登录状态已经换新，忽略
      if (err.staleAuth || !getToken()) return
      forgetIdentity('登录状态已失效，请重新登录一次')
      return
    }
    // 本地已经有一屏内容：弱网下安静用缓存，别拿一条「连不上」盖住能看的历史
    if (err.status !== 403 && S.sessions.length) return
    const notice = $('notice')
    notice.hidden = false
    notice.innerHTML = ''
    const text = document.createElement('span')
    if (err.status === 403) {
      text.textContent = '这个身份没有对话权限，换一个账号或让管理员在「角色」里授权。'
      notice.append(text)
    } else {
      /* §299 连不上（断网、DNS 掉了、服务停着）时说人话：不要把 fetch 的英文原样端上来，
         也不假装"还没有对话"——本机这份要是有，上面那条早退就已经把它留住了。 */
      const offline = !err || !err.status
      text.textContent = offline ? '服务连不上' : `连不上服务：${err.message}`
      const again = document.createElement('button')
      again.type = 'button'
      again.className = 'notice-act'
      again.textContent = '重试'
      again.addEventListener('click', () => { notice.hidden = true; loadSessions() })
      notice.append(text, document.createElement('br'), again)
    }
  } finally {
    if (!quiet) {
      S.sessionsLoading = false
      drawerApi.refresh?.()
    }
    // 列表里还有没结束的任务就继续盯着：任务在电脑那头跑完，这行别一直写着「进行中」
    sessWatchStart()
  }
}

/** 把一份会话列表接到界面上。本地镜像和网络回来的都走这里，
    fromCache 时不发「任务跑完了」的推送——缓存里的旧状态不是刚发生的事。 */
function applySessionRows(all, opts = {}) {
  // §200：本地有还没推上去的动作，就先用它盖住服务端那份（最后一次操作赢）
  const rows = applyPending(Array.isArray(all) ? all : [])
  const fp = sessionFp(rows)
  // 换新之前先记下每条任务原来是什么状态：推送只对「从没结束变成结束了」那一次发声
  const prevTasks = new Map((S.sessions || []).filter((s) => s?.workTask).map((s) => [s.id, s.workTask.status || '']))
  // 归档的会话从主列表里摘出去，单独留给「已归档」；服务端不改排序，桌面端照旧全量看
  S.archived = rows.filter((s) => s && s.archivedAt)
  S.sessions = rows.filter((s) => s && !s.archivedAt)
  // §201：置顶恒在最上，本地刚置顶的那条不许被服务端那份顺序打回原位
  reorderPinned()
  S.sessFp = fp
  seedReads(rows)
  // 桌面那头跑完的任务，这台手机也得被叫一声（规则跟本机跑完那条一样，走 pushNotice）
  if (!opts.fromCache) notifyFinishedTasks(prevTasks, S.sessions)
  renderSessions()
  syncArchivedRow()
  // 列表是新数据，胶囊上的位置/项目也跟着对一遍（别人在桌面端改过也要跟着变）
  refreshCaps()
  $('notice').hidden = true
}
/* 会话列表里的任务状态自愈：任务详情页会自己刷新（§92），列表上那一行也得跟着走，
   否则任务在电脑那头跑完了，手机列表还写着「进行中」。
   只在真有没结束的任务时才问，10 秒一次；看不见、或者没有运行中的任务就立刻停。 */
const SESS_WATCH_MS = 10000
let sessWatchTimer = null

/** 列表指纹：会话 id、任务状态与步数、标题、归档/置顶/分享状态，变了才重排 */
function sessionFp(all) {
  return (all || []).map((s) => [
    s.id,
    s.workTask?.status || '',
    s.workTask?.stepDone ?? '',
    s.workTask?.stepTotal ?? '',
    s.title || '',
    s.archivedAt || '',
    s.pinnedAt || '',
    s.shareToken || '',
    // 胶囊（执行位置 / 项目）也看这几列：换过位置或项目，列表要跟着重排一次，
    // 否则本地那份一旦先落屏，S.sessions 就被钉死在过期的会话行上
    s.environment || '',
    s.deviceId || '',
    s.spaceId || '',
    s.spaceKind || '',
    s.projectName || '',
    s.projectMode || '',
  ].join(':')).join('|')
}

function sessWatchRunning() {
  if (S.liveIds && S.liveIds.size) return true
  return (S.sessions || []).some((s) => {
    const st = s?.workTask?.status || ''
    return st === 'running' || st === 'queued' || st === 'waiting_approval' || st === 'waiting_user'
  })
}

function sessWatchStop() {
  if (sessWatchTimer) { clearInterval(sessWatchTimer); sessWatchTimer = null }
}

function sessWatchStart() {
  if (sessWatchTimer || document.hidden) return
  if (!sessWatchRunning()) return
  sessWatchTimer = setInterval(() => { void sessWatchTick() }, SESS_WATCH_MS)
}

async function sessWatchTick() {
  if (document.hidden) return
  if (!sessWatchRunning()) { sessWatchStop(); return }
  // 强制整份拉：状态变化进不了增量日志，短路会让这一行永远停在「进行中」
  await loadSessions({ quiet: true, force: true })
  if (!sessWatchRunning()) sessWatchStop()
}

/* 任务从「没结束」落到终态：给一条通知。桌面那头跑完的活儿，手机不该一声不响。
   只看这一次变化——本来就已经结束的任务，进来多少次都不再叫。 */
const TASK_TERMINAL = new Set(['completed', 'partial', 'failed', 'cancelled'])
const TASK_DONE_KIND = { completed: 'task', partial: 'task', failed: 'fail', cancelled: 'fail' }
const TASK_DONE_TEXT = { completed: '已完成', partial: '部分完成', failed: '没跑成', cancelled: '已取消' }

function notifyFinishedTasks(prev, list) {
  for (const s of list || []) {
    const status = s?.workTask?.status || ''
    const kind = TASK_DONE_KIND[status]
    if (!kind || !TASK_TERMINAL.has(status)) continue
    const before = prev.get(s.id) || ''
    if (!before || TASK_TERMINAL.has(before)) continue
    // 本机自己跑完的那条，回合结束时已经推过，这里不重复叫
    if (S.streaming && s.id === S.sessionId) continue
    pushNotice(kind, { title: s.title || '工作任务', body: TASK_DONE_TEXT[status] || '', sessionId: s.id })
  }
}

/* ── 本机已读：未读红点按"这台手机看没看过"算，不跟着桌面端一起清零 ── */
const READS_KEY = 'eab.shell.reads'

function loadReads() {
  try { return JSON.parse(localStorage.getItem(READS_KEY) || '{}') || {} } catch { return {} }
}
function saveReads(map) {
  try { localStorage.setItem(READS_KEY, JSON.stringify(map)) } catch { /* 存不下就算了 */ }
}
function markSessionRead(id) {
  if (!id) return
  const map = loadReads()
  map[id] = Date.now()
  saveReads(map)
}
/** 第一次装上：把现有会话都当作已读，别一开 App 满屏红点 */
function seedReads(sessions) {
  const map = loadReads()
  if (Object.keys(map).length) return
  for (const s of sessions) map[s.id] = Date.parse(s.updatedAt) || Date.now()
  saveReads(map)
}
function hasLocalUnread(s) {
  const at = Date.parse(s.updatedAt) || 0
  return at > (loadReads()[s.id] || 0)
}

/** 会话按"今天 / 昨天 / 更早"分组：一屏里最想找的一定是最近那几条 */
function dayBucket(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '更早'
  const now = new Date()
  const d = new Date(t)
  if (d.toDateString() === now.toDateString()) return '今天'
  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return '昨天'
  return '更早'
}

/* ══════════════════════════════ 多选（会话列表）
   长按某条会话进来：标题行整条让位给 取消 / 已选 n / 删除，行首多一个圆圈。
   只做删除 —— 服务端没有批量接口，这里按 id 逐条 DELETE，成功几个就说几个。 */
const SEL = { on: false, ids: new Set() }

function updateSelBar() {
  const n = SEL.ids.size
  $('sel-count').textContent = n ? `已选 ${n}` : '未选'
  $('sel-del').disabled = n === 0
  // 选中的全都已经置顶了，按钮就变成"取消置顶"；不用再翻列表确认哪条还在顶上
  const allPinned = n > 0 && [...SEL.ids].every((id) => {
    const s = S.sessions.find((x) => x.id === id)
    return s && pinMs(s.pinnedAt) > 0
  })
  $('sel-pin').disabled = n === 0
  $('sel-pin').textContent = allPinned ? '取消置顶' : '置顶'
}

function enterPick(id) {
  if (SEL.on) return
  SEL.on = true
  SEL.ids = new Set(id ? [id] : [])
  $('screen-list').classList.add('is-selecting')
  $('sel-bar').hidden = false
  updateSelBar()
  renderSessions()
  try { if (navigator.vibrate) navigator.vibrate(12) } catch { /* ignore */ }
}

function exitPick() {
  if (!SEL.on) return
  SEL.on = false
  SEL.ids = new Set()
  $('screen-list').classList.remove('is-selecting')
  $('sel-bar').hidden = true
  renderSessions()
}

function togglePick(id, node) {
  if (SEL.ids.has(id)) SEL.ids.delete(id)
  else SEL.ids.add(id)
  updateSelBar()
  // 只动这一行：整表重画会把人正在看的位置弹走
  if (node) {
    const on = SEL.ids.has(id)
    node.classList.toggle('is-sel', on)
    const dot = node.querySelector('.pick-dot')
    if (dot) dot.classList.toggle('is-on', on)
  }
}

async function pinPicked() {
  const ids = [...SEL.ids]
  if (!ids.length) return
  // 选中的全部已置顶 → 这一次是取消；否则统一置顶（混选状态按"置顶"处理，人想的就是把它们顶上去）
  const allPinned = ids.every((id) => {
    const s = S.sessions.find((x) => x.id === id)
    return s && pinMs(s.pinnedAt) > 0
  })
  const pinned = !allPinned
  // §200：批量置顶也只改本地 + 排队，不等每一条的往返
  for (const id of ids) {
    const hit = S.sessions.find((x) => x.id === id)
    if (hit) hit.pinnedAt = pinned ? new Date().toISOString() : null
    await outboxAdd('pin', id, { pinned })
  }
  reorderPinned()
  renderSessions()
  exitPick()
  const verb = pinned ? '已置顶' : '已取消置顶'
  toast(verb + ' ' + ids.length + ' 个')
  void outboxFlush()
}

function askDeletePicked() {
  const ids = [...SEL.ids]
  if (!ids.length) return
  openSheet([
    {
      label: ids.length === 1 ? '删除这个对话' : `删除 ${ids.length} 个对话`,
      danger: true,
      onClick: () => void deletePicked(ids),
    },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

async function deletePicked(ids) {
  // §200：多选删除同样本地先落，一次排完再推
  for (const id of ids) {
    dropSessionLocal(id)
    if (S.sessionId === id) S.sessionId = null
    await outboxAdd('del', id, {})
  }
  exitPick()
  toast(navigator.onLine === false ? '已删除，联网后同步' : '已删除 ' + ids.length + ' 个')
  void outboxFlush()
}

/* ══════════════════════════════ 会话长按菜单
   侧栏一行按下去就地弹一张动作表（豆包同一套手感）：顶上写清在操作谁，下面只摆
   服务端真支持的动作——置顶/取消置顶（/pin）、重命名（PATCH）、分享与复制分享链接
   （/share，服务端签只读链接）、多选、归档（/archive）、删除（DELETE）。 */
const ICON_MENU_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.4 3.6h5.2l-.9 4.6 3.7 3.7v1.9h-4.4v6.6L12 22l-1-1.6v-6.6H6.6v-1.9l3.7-3.7-.9-4.6z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'
const ICON_MENU_RENAME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 19 1-4.2L16.6 4.2a1.6 1.6 0 0 1 2.3 0l.9.9a1.6 1.6 0 0 1 0 2.3L9.2 18 5 19Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'
const ICON_MENU_PICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6.5h9M5 12h9M5 17.5h6M18 15.4l1.9 1.9 3-3.3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_MENU_SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="17.2" cy="6.6" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="6.8" cy="12" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="17.2" cy="17.4" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M9 10.8 15 7.8M9 13.2l6 3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'
const ICON_MENU_LINK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.2 13.8a3.6 3.6 0 0 0 5.1 0l2.6-2.6a3.6 3.6 0 0 0-5.1-5.1l-1.3 1.3M13.8 10.2a3.6 3.6 0 0 0-5.1 0l-2.6 2.6a3.6 3.6 0 0 0 5.1 5.1l1.3-1.3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_MENU_MORE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5.4" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="18.6" cy="12" r="1.7" fill="currentColor"/></svg>'
const ICON_MENU_ARCHIVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16v3.2H4zM5.6 9.7v8.6h12.8V9.7M9.8 13.2h4.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>'
const ICON_MENU_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.8 7.2h14.4M9.4 7.2V4.9h5.2v2.3M7 7.2l.9 12.1a1.6 1.6 0 0 0 1.6 1.5h5a1.6 1.6 0 0 0 1.6-1.5L17 7.2M10.3 11v6M13.7 11v6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_MENU_CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 8.2V12l2.8 1.7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'
const ICON_MENU_PLUGIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8 20 8l-8 4.2L4 8zM4 12l8 4.2 8-4.2M4 16l8 4.2 8-4.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'

function sessionMenu(s) {
  if (!s || !s.id) return
  /* §267：长按在抽屉里就留在抽屉里。浮卡现在压在抽屉之上（`.sheet-mask.is-float` 提到 z 46，
     高于抽屉的透明接招层），收卡片回到的还是抽屉 —— 不再先收抽屉再跳到对话页。
     只有真要离开抽屉的动作（重命名弹窗、多选页、任务详情）才顺手把抽屉收掉。 */
  const leavesDrawer = (fn) => () => {
    if (drawerApi.isOpen?.()) drawerApi.close?.(true)
    fn()
  }
  const work = isWorkSession(s)
  const pinned = pinMs(s.pinnedAt) > 0
  const archived = Boolean(s.archivedAt)
  /* 豆包那张浮动卡的分法：一条动作不写标题行、分组之间留白、删除红字，
     放不下的两件收在「更多」里点开就地铺开，不另开一层、也不留「取消」行（点空白处收）。 */
  openSheet([
    { label: pinned ? '取消置顶' : '置顶', icon: ICON_MENU_PIN, onClick: () => void pinSession(s, !pinned) },
    { label: '重命名', icon: ICON_MENU_RENAME, onClick: leavesDrawer(() => openRename({ kind: 'session', id: s.id, title: s.title || '未命名对话', work })) },
    { label: '分享', icon: ICON_MENU_SHARE, onClick: () => void shareSession(s) },
    { label: '复制分享链接', icon: ICON_MENU_LINK, onClick: () => void copyShareLink(s) },
    /* 多选跟着上面那几件"原地处理"的动作走：它不改变会话状态，只是换个操作姿态；
       归档与删除才是对整条会话下手，要让它们相邻 */
    { label: '多选', icon: ICON_MENU_PICK, onClick: leavesDrawer(() => pickFrom(s.id)) },
    { label: archived ? '取消归档' : '归档', icon: ICON_MENU_ARCHIVE, gap: true, onClick: () => void archiveSession(s, !archived) },
    { label: '删除', icon: ICON_MENU_TRASH, gap: true, danger: true, onClick: () => askDeleteSession(s) },
    { label: '更多', icon: ICON_MENU_MORE, gap: true, expand: () => moreMenuItems(s) },
  ], { floating: true })
}

/** 「更多」里那几件低频但真用得上的：把整条对话变成一段文字 */
function moreMenuItems(s) {
  const items = []
  // §267：任务详情是整页，先把抽屉收掉再翻页；复制 / 导出留在原处，不打断
  if (isWorkSession(s)) {
    items.push({
      label: '任务详情',
      icon: ICON_MENU_TASK,
      onClick: () => {
        if (drawerApi.isOpen?.()) drawerApi.close?.(true)
        void openTask(s)
      },
    })
  }
  items.push({ label: '复制全文', icon: ICON_MENU_COPY, onClick: () => void copySessionAll(s) })
  items.push({ label: '导出 Markdown', icon: ICON_MENU_SAVE, onClick: () => void exportSessionMarkdown(s) })
  return items
}

/* 更多：低频但真用得上的两件——把整条对话变成一段文字。
   「复制全文」给直接粘进群；「导出 Markdown」给要存档的人：壳里能分享文件就走分享面板，
   走不通退回浏览器下载。两件都吃服务端已有的 /export?format=md，不新增接口。 */
const ICON_MENU_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="10.4" height="10.4" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M15.2 6.6a2 2 0 0 0-2-2H6.8a2 2 0 0 0-2 2v6.4a2 2 0 0 0 2 2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'
const ICON_MENU_SAVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.4v9.6m0 0 3.6-3.6M12 14l-3.6-3.6M5.4 15.6v2.6a1.6 1.6 0 0 0 1.6 1.6h10a1.6 1.6 0 0 0 1.6-1.6v-2.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_MENU_TASK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.6" y="5" width="14.8" height="14" rx="3.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8.4 10.2h7.2M8.4 13.8h4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'

/* ── 工作任务详情：进度、产物、计划。手机端不给暂停/取消（桌面工作台的事） ── */
const TASK_STATUS_TEXT = {
  running: '进行中',
  waiting_approval: '等待审批',
  waiting_user: '等待你确认',
  paused: '已暂停',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
}
const ICON_TASK_DONE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="currentColor" opacity=".16"/><path d="m8 12.4 2.6 2.6L16 9.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_TASK_RUN = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="1.8" opacity=".45"/><path d="M12 3.6a8.4 8.4 0 0 1 8.4 8.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>'
const ICON_TASK_TODO = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="1.6" opacity=".4"/></svg>'

function taskStatusText(status) { return TASK_STATUS_TEXT[status] || '进行中' }

function taskKindText(kind) {
  if (kind === 'image') return '图片'
  if (kind === 'sheet') return '表格'
  if (kind === 'document') return '文档'
  if (kind === 'slide') return '幻灯片'
  return ''
}

async function openTask(s) {
  if (!s || !s.id) return
  closeSheet()
  taskLiveStop()
  S.taskRendered = false
  S.taskFp = ''
  S.task = { sessionId: s.id, id: '', status: '', title: s.title || '' }
  S.taskEvents = []
  S.taskEventShown = TASK_EVENT_PAGE
  $('btn-task-more').hidden = true
  $('task-title').textContent = s.title || '工作任务'
  $('task-sub').textContent = ''
  $('task-artifacts').innerHTML = ''
  $('task-changes').innerHTML = ''
  $('task-steps').innerHTML = ''
  $('task-events').innerHTML = ''
  $('task-artifacts-title').hidden = true
  $('task-changes-title').hidden = true
  $('task-steps-title').hidden = true
  $('task-events-title').hidden = true
  $('task-empty').hidden = true
  showScreen('task')
  $('task-scroll').scrollTop = 0
  try {
    const list = await api(`/api/work-tasks?sessionId=${encodeURIComponent(s.id)}`)
    const task = list?.task
      || (list?.tasks || []).find((t) => t.sessionId === s.id)
      || (list?.tasks || [])[0]
      || s.workTask
    if (!task || !task.id) { $('task-empty').hidden = false; return }
    S.task.id = task.id
    const detail = await api(`/api/work-tasks/${encodeURIComponent(task.id)}`)
    renderTask(detail, task, s)
  } catch (err) {
    $('task-empty').hidden = false
    toast(err.message || '任务详情没取到')
  }
}

/* 暂停 / 继续 / 取消：只有跑着的任务才给暂停，停下来的才给继续，收尾的不给动作 */
function taskActionsOf(status) {
  if (status === 'running' || status === 'queued') return ['pause', 'cancel']
  if (status === 'paused') return ['resume', 'cancel']
  if (status === 'waiting_approval' || status === 'waiting_user') return ['cancel']
  return []
}

const TASK_ACTION_TEXT = { pause: '暂停', resume: '继续', cancel: '取消任务' }

function openTaskMenu() {
  const t = S.task
  if (!t?.id) return
  const actions = taskActionsOf(t.status)
  if (!actions.length) return
  const items = actions.map((a) => ({
    label: TASK_ACTION_TEXT[a],
    ...(a === 'cancel' ? { danger: true } : {}),
    // 取消是收不回来的动作：先过一道确认浮层，免得手滑
    onClick: () => (a === 'cancel' ? openTaskCancelConfirm() : void runTaskAction(a)),
  }))
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items, { head: { icon: ICON_MENU_TASK, title: t.title || '工作任务', work: true } })
}

/** 取消任务前的一道确认：只在浮层里再问一次，不弹浏览器 confirm */
function openTaskCancelConfirm() {
  const t = S.task
  if (!t?.id) return
  openSheet([
    { label: '确认取消任务', danger: true, onClick: () => void runTaskAction('cancel') },
    { label: '返回', cancel: true, onClick: () => {} },
  ], { head: { icon: ICON_MENU_TASK, title: t.title || '工作任务', work: true } })
}

async function runTaskAction(action) {
  const t = S.task
  if (!t?.id) return
  try {
    await api(`/api/work-tasks/${encodeURIComponent(t.id)}/${action}`, { method: 'POST' })
    toast({ pause: '已暂停', resume: '已继续', cancel: '已取消' }[action] || '已处理')
    await reloadTask()
  } catch (err) {
    toast(err.message || '操作没成功')
  }
}

async function reloadTask() {
  const t = S.task
  if (!t?.id) return
  try {
    const detail = await api(`/api/work-tasks/${encodeURIComponent(t.id)}`)
    renderTask(detail, detail?.task || { id: t.id, title: t.title }, { title: t.title })
  } catch (err) {
    toast(err.message || '任务详情没取到')
  }
}

function renderTask(detail, task, s) {
  // 静默重画要保持「人正看着什么」：滚动位置、摊开的 diff、动态展开到第几条
  const scrollBox = $('task-scroll')
  const keepScroll = scrollBox ? scrollBox.scrollTop : 0
  const openDiffs = new Set()
  document.querySelectorAll('#task-changes .task-diff').forEach((d, i) => { if (!d.hidden) openDiffs.add(i) })
  const keepShown = S.taskRendered ? (Number(S.taskEventShown) || TASK_EVENT_PAGE) : TASK_EVENT_PAGE
  const t = detail?.task || task || {}
  const artifacts = (detail?.artifacts || []).filter((a) => a && a.status !== 'missing')
  const steps = (detail?.plan?.steps || []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0))
  const progress = detail?.progress || {}
  const stepDone = Number(progress.stepDone ?? t.stepDone ?? 0) || 0
  const stepTotal = Number(progress.stepTotal ?? t.stepTotal ?? steps.length ?? 0) || 0

  $('task-title').textContent = t.title || s?.title || '工作任务'
  const bits = [taskStatusText(t.status)]
  if (stepTotal) bits.push(`${stepDone}/${stepTotal} 步`)
  if (artifacts.length) bits.push(`${artifacts.length} 个产物`)
  $('task-sub').textContent = bits.join(' · ')
  S.task = { ...(S.task || {}), id: t.id || S.task?.id || '', status: t.status || '', title: t.title || s?.title || '' }
  $('btn-task-more').hidden = taskActionsOf(t.status).length === 0

  // 产物：有 workspace 文件 id 的点了直接进预览，没有的就只是清单
  const box = $('task-artifacts')
  box.innerHTML = ''
  $('task-artifacts-title').hidden = artifacts.length === 0
  for (const a of artifacts) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const name = document.createElement('span')
    name.className = 'arch-title'
    name.textContent = a.name || String(a.relPath || '').split('/').pop() || '未命名产物'
    const meta = document.createElement('span')
    meta.className = 'arch-meta'
    meta.textContent = [taskKindText(a.kind), a.sizeBytes ? spaceSizeText(a.sizeBytes) : ''].filter(Boolean).join(' · ')
    main.append(name, meta)
    if (a.fileId) {
      const file = { id: a.fileId, name: a.name, mime: a.mime, size: a.sizeBytes, relPath: a.relPath }
      main.addEventListener('click', () => openView(file))
    } else {
      main.disabled = true
    }
    row.append(main)
    box.append(row)
  }

  // 改动：任务动过哪些文件，一行一个；带 diff 的点一下就地展开
  // 服务端字段是 path/kind，Mock 里是 relPath/changeType，两种都认
  const changePathOf = (c) => String(c.relPath || c.path || '')
  const changeKindOf = (c) => {
    const k = String(c.changeType || c.kind || '').toLowerCase()
    if (k === 'created' || k === 'create' || k === 'add') return '新增'
    if (k === 'deleted' || k === 'delete' || k === 'remove') return '删除'
    if (k === 'renamed' || k === 'rename' || k === 'move') return '改名'
    return '修改'
  }
  const changes = (detail?.changes || []).filter((c) => c && changePathOf(c))
  const cbox = $('task-changes')
  cbox.innerHTML = ''
  $('task-changes-title').hidden = changes.length === 0
  let ci = -1
  for (const c of changes) {
    ci += 1
    const lines = Array.isArray(c.diff?.lines) ? c.diff.lines : []
    const row = document.createElement('div')
    row.className = 'arch-row'
    const main = document.createElement(lines.length ? 'button' : 'div')
    if (lines.length) main.type = 'button'
    main.className = 'arch-main'
    const title = document.createElement('span')
    title.className = 'arch-title'
    title.textContent = changePathOf(c).split('/').pop() || changePathOf(c)
    const meta = document.createElement('span')
    meta.className = 'arch-meta'
    const kind = changeKindOf(c)
    const counts = lines.length ? `+${Number(c.diff?.added) || 0} −${Number(c.diff?.removed) || 0}` : ''
    meta.textContent = [kind, changePathOf(c).split('/').slice(0, -1).join('/'), counts].filter(Boolean).join(' · ')
    main.append(title, meta)
    row.append(main)
    cbox.append(row)
    if (!lines.length) continue
    // diff 折叠块：默认收起，点行就地摊开
    const diff = document.createElement('pre')
    diff.className = 'task-diff'
    diff.hidden = !openDiffs.has(ci)
    for (const l of lines) {
      const span = document.createElement('span')
      span.className = l.type === 'add' ? 'is-add' : 'is-del'
      span.textContent = `${l.type === 'add' ? '+' : '−'} ${l.text}`
      diff.append(span)
    }
    if (c.diff?.truncated) {
      const more = document.createElement('span')
      more.className = 'is-more'
      more.textContent = '…'
      diff.append(more)
    }
    cbox.append(diff)
    main.addEventListener('click', () => { diff.hidden = !diff.hidden })
  }

  // 计划：一步一行，左边是状态点
  const sbox = $('task-steps')
  sbox.innerHTML = ''
  $('task-steps-title').hidden = steps.length === 0
  for (const st of steps) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    const dot = document.createElement('span')
    dot.className = `task-dot is-${st.status || 'pending'}`
    dot.innerHTML = st.status === 'done' ? ICON_TASK_DONE : st.status === 'running' ? ICON_TASK_RUN : ICON_TASK_TODO
    const main = document.createElement('div')
    main.className = 'arch-main'
    const title = document.createElement('span')
    title.className = 'arch-title'
    title.textContent = st.title || `第 ${st.seq} 步`
    const meta = document.createElement('span')
    meta.className = 'arch-meta'
    meta.textContent = [st.phase, st.status === 'done' ? '已完成' : st.status === 'running' ? '进行中' : st.status === 'failed' ? '失败' : st.status === 'skipped' ? '跳过' : '未开始']
      .filter(Boolean).join(' · ')
    main.append(title, meta)
    row.append(dot, main)
    sbox.append(row)
  }

  // 动态：只留关键几类事件，倒序，先给 8 条——工具调用那种流水账放在手机屏上只会淹掉正文
  const keep = new Set(['created', 'plan', 'step', 'file', 'artifact', 'approval', 'paused', 'resumed', 'completed', 'failed', 'cancelled'])
  S.taskEvents = (detail?.events || [])
    .filter((e) => e && keep.has(String(e.type || '')))
    .map((e) => ({ at: Number(e.createdAt) || 0, text: String(e.payload?.summary || e.payload?.message || '') }))
    .filter((e) => e.text)
    .sort((a, b) => b.at - a.at)
  S.taskEventShown = Math.max(TASK_EVENT_PAGE, Number(keepShown) || TASK_EVENT_PAGE)
  renderTaskEvents()

  if (scrollBox) scrollBox.scrollTop = keepScroll
  S.taskFp = taskFingerprint(detail)
  S.taskRendered = true
  if (taskLiveLive()) taskLiveStart()
  else taskLiveStop()
}

/** 动态一屏先摆 8 条，底部「看更早」每点一次多给 8 条，给完就收起按钮 */
const TASK_EVENT_PAGE = 8

function renderTaskEvents() {
  const all = S.taskEvents || []
  const shown = Math.min(Number(S.taskEventShown) || TASK_EVENT_PAGE, all.length)
  const ebox = $('task-events')
  ebox.innerHTML = ''
  $('task-events-title').hidden = all.length === 0
  for (const e of all.slice(0, shown)) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    const main = document.createElement('div')
    main.className = 'arch-main'
    const title = document.createElement('span')
    title.className = 'arch-title'
    title.textContent = e.text
    const meta = document.createElement('span')
    meta.className = 'arch-meta'
    meta.textContent = taskEventTime(e.at)
    main.append(title, meta)
    row.append(main)
    ebox.append(row)
  }
  if (shown >= all.length) return
  const more = document.createElement('button')
  more.type = 'button'
  more.id = 'task-events-more'
  more.className = 'task-more'
  more.textContent = '看更早'
  more.addEventListener('click', () => {
    S.taskEventShown = shown + TASK_EVENT_PAGE
    renderTaskEvents()
  })
  ebox.append(more)
}

/* 任务页静默自愈：任务还在跑的时候，不开自动刷新就永远停在你进来那一刻的进度。
   每 5 秒问一次，指纹没变连 DOM 都不碰——所以看不见闪；变了才重画，并保住
   滚动位置、摊开的 diff、动态已展开的条数。 */
const TASK_LIVE_MS = 5000
let taskLiveTimer = null

function taskLiveLive() {
  const st = S.task?.status || ''
  return st === 'running' || st === 'queued' || st === 'waiting_approval' || st === 'waiting_user'
}

function taskLiveStop() {
  if (taskLiveTimer) { clearInterval(taskLiveTimer); taskLiveTimer = null }
}

function taskLiveStart() {
  if (taskLiveTimer || !taskLiveLive()) return
  taskLiveTimer = setInterval(() => { void taskLiveTick() }, TASK_LIVE_MS)
}

/** 只挑「会变」的字段算指纹：状态、步数、产物/改动条数、事件条数与最后一条 */
function taskFingerprint(detail) {
  const t = detail?.task || {}
  const ev = detail?.events || []
  const last = ev[ev.length - 1]
  const steps = detail?.plan?.steps || []
  return [
    t.status || '',
    Number(detail?.progress?.stepDone ?? t.stepDone ?? 0),
    Number(detail?.progress?.stepTotal ?? t.stepTotal ?? 0),
    (detail?.artifacts || []).length,
    (detail?.changes || []).length,
    ev.length,
    last ? String(last.id || last.createdAt || '') : '',
    steps.map((s) => s.status || '').join(''),
  ].join('|')
}

async function taskLiveTick() {
  const t = S.task
  if (!t?.id || !taskLiveLive()) { taskLiveStop(); return }
  if (document.hidden) return
  if ($('screen-task')?.hidden !== false) { taskLiveStop(); return }
  try {
    const detail = await api(`/api/work-tasks/${encodeURIComponent(t.id)}`, { cache: 'no-store' })
    if (taskFingerprint(detail) === S.taskFp) return
    renderTask(detail, detail?.task || { id: t.id, title: t.title }, { title: t.title })
  } catch { /* 静默：网络抖一下不该在任务页弹提示 */ }
}

/** 动态里的时间：当天只给时分，往前就给月日 */
function taskEventTime(at) {
  if (!at) return ''
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  const now = new Date()
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return hm
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
}

/** 取整条对话的 Markdown：/export 回的是纯文本，不能走 api()（那里只认 JSON）。 */
async function sessionMarkdown(s) {
  const res = await fetch(withAs(`/api/chat/sessions/${encodeURIComponent(s.id)}/export?format=md`), {
    cache: 'no-store',
    headers: authHeaders(),
  })
  if (!res.ok) throw new Error(res.status === 404 ? '会话不存在或已删除' : `导出失败（${res.status}）`)
  return res.text()
}

function markdownName(s) {
  const base = String(s.title || '对话').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || '对话'
  return `${base}.md`
}

async function copySessionAll(s) {
  try {
    const md = await sessionMarkdown(s)
    toast((await copyShareText(md)) ? '全文已复制' : '复制不了，先导出吧')
  } catch (err) {
    toast(err.message || '没取到全文')
  }
}

async function exportSessionMarkdown(s) {
  try {
    const md = await sessionMarkdown(s)
    const name = markdownName(s)
    const file = new File([md], name, { type: 'text/markdown;charset=utf-8' })
    // 壳里能分享文件就交给系统（微信/钉钉/文件管理器），不行再退回下载
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name })
        return
      } catch { /* 用户取消或系统不接，落到下载 */ }
    }
    const url = URL.createObjectURL(file)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.rel = 'noopener'
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
    toast('已导出')
  } catch (err) {
    toast(err.message || '导出没成功')
  }
}

/* 归档只是把它从「最近」和「全部对话」里收起来：消息还在，随时能在「我的 → 已归档」翻出来。
   当前正开着的会话被归档时，页面不动——人可能还在读，硬跳走才叫打断。 */
async function archiveSession(s, archived, silent = false) {
  // §200：归档先本地落（分组、计数立刻对），动作进队列
  s.archivedAt = archived ? new Date().toISOString() : null
  S.sessions = (S.sessions || []).filter((x) => x.id !== s.id)
  S.archived = (S.archived || []).filter((x) => x.id !== s.id)
  if (archived) S.archived.push(s)
  else S.sessions.push(s)
  renderSessions()
  syncArchivedRow()
  if ($('screen-archived')?.hidden === false) renderArchived()
  await outboxAdd('arc', s.id, { archived })
  if (!silent) toast(archived ? '已归档' : '已取消归档')
  void outboxFlush()
}

/* ══════════════════════════════ 已归档
   归档不删消息，只把它从「最近」和「全部对话」里收起来。这一页是唯一出口：
   点行照常进对话（还能读、还能接着问），右边「恢复」把它放回列表。 */
function syncArchivedRow() {
  const el = $('row-archived-value')
  if (el) el.textContent = S.archived.length ? `${S.archived.length} 个` : ''
}

async function openArchived() {
  showScreen('archived')
  if (!S.archived.length) {
    $('archived-list').innerHTML = skeletonSessions(3)
    $('archived-empty').hidden = true
  }
  // §218：上次没消费掉的那份记账（游标已推、镜像还没跟上）冷启动先接回来
  await syncDirtyLoad()

  await loadSessions()
  renderArchived()
}

function renderArchived() {
  const box = $('archived-list')
  box.innerHTML = ''
  const items = S.archived
    .slice()
    .sort((a, b) => (Date.parse(b.archivedAt) || 0) - (Date.parse(a.archivedAt) || 0))
  $('archived-empty').hidden = items.length > 0
  if (!items.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const s of items) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = s.id

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'arch-title'
    t.textContent = s.title || '未命名对话'
    const m = document.createElement('span')
    m.className = 'arch-meta'
    m.textContent = [isWorkSession(s) ? '工作任务' : '', String(s.updatedAt || '').slice(5, 16).replace('T', ' ')].filter(Boolean).join(' · ')
    main.append(t, m)
    main.addEventListener('click', () => openChat(s.id, s.title))

    const restore = document.createElement('button')
    restore.type = 'button'
    restore.className = 'arch-restore'
    restore.textContent = '恢复'
    restore.addEventListener('click', () => void archiveSession(s, false))

    row.append(main, restore)
    wrap.append(row)
  }
}

/* ══════════════════════════════ 分享链接
   服务端签一枚只读 token（/s/<token>，默认 7 天），拿到的人在浏览器里不登录就能读正文。
   「分享」先走系统分享面板（微信/钉钉都在里面），壳里没有面板就退回「复制链接」浮层；
   「复制分享链接」不进面板，直接复制。
   同一会话重复点：服务端把同一枚 token 还回来，链接不会一次一个样。 */
function shareLinkOf(path) {
  const value = String(path || '')
  if (/^https?:/i.test(value)) return value
  return API_BASE + value
}

async function copyShareText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch { /* 壳里没有剪贴板权限时走下面这条老路 */ }
  try {
    const box = document.createElement('textarea')
    box.value = text
    box.setAttribute('readonly', '')
    box.style.position = 'fixed'
    box.style.opacity = '0'
    document.body.append(box)
    box.select()
    box.setSelectionRange(0, text.length)
    const done = document.execCommand('copy')
    box.remove()
    return done
  } catch {
    return false
  }
}

async function requestShareLink(s) {
  const data = await api(`/api/chat/sessions/${encodeURIComponent(s.id)}/share`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  // 我的页那一行写的是「几个」，签完顺手对一次，不靠猜
  void loadShares()
  return shareLinkOf(data?.path)
}

async function shareSession(s) {
  let link = ''
  try {
    link = await requestShareLink(s)
  } catch (err) {
    toast(err.message || '分享没成功')
    return
  }
  // 系统分享面板：能拉起来就用它，用户自己挑发到哪儿
  if (navigator.share) {
    try {
      await navigator.share({ title: s.title || 'EAB 对话', url: link })
      return
    } catch { /* 用户取消或壳不支持，落到浮层里给手动复制 */ }
  }
  openSheet([
    { label: '复制链接', desc: link, onClick: () => void copyShareLink(s, link) },
    { label: '停止分享', danger: true, onClick: () => void stopShare(s) },
    { label: '取消', cancel: true, onClick: () => {} },
  ], { head: { icon: sessionGlyph(isWorkSession(s)), title: s.title || '未命名对话', work: isWorkSession(s) } })
}

async function copyShareLink(s, known = '') {
  let link = known
  try {
    if (!link) link = await requestShareLink(s)
  } catch (err) {
    toast(err.message || '链接没生成')
    return
  }
  toast((await copyShareText(link)) ? '链接已复制' : '复制不了，进「分享」手选')
}

async function stopShare(s) {
  try {
    await api(`/api/chat/sessions/${encodeURIComponent(s.id)}/share`, { method: 'DELETE' })
    toast('链接已停止')
    if ($('screen-shares')?.hidden === false) await loadShares().then(renderShares)
  } catch (err) {
    toast(err.message || '没停掉')
  }
}

/* ──────────── 分享记录
   链接是 bearer：拿到就能看，所以得有一个地方能看见"现在有哪些链接在外面活着"，并且随时能停。
   一行一条会话，副行写还剩几天；右边一个「停止」。 */
async function loadShares() {
  try {
    const data = await api('/api/chat/shares')
    S.shares = Array.isArray(data?.shares) ? data.shares : []
  } catch {
    S.shares = []
  }
  syncShareRow()
  return S.shares
}

function syncShareRow() {
  const el = $('row-shares-value')
  if (el) el.textContent = S.shares.length ? `${S.shares.length} 个` : ''
}

function daysLeft(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso) - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return '已到期'
  const days = Math.ceil(ms / 86400000)
  return days <= 1 ? '今天到期' : `还剩 ${days} 天`
}

/** 分享行副行：「3 次浏览 · 最近 04:10」，没人开过就直说 */
function shareViewText(item) {
  const views = Number(item?.views || 0)
  if (!views) return '还没人打开'
  const at = item.lastViewedAt ? taskEventTime(Date.parse(item.lastViewedAt)) : ''
  return at ? `${views} 次浏览 · 最近 ${at}` : `${views} 次浏览`
}

async function openShares() {
  showScreen('shares')
  if (!S.shares.length) {
    $('shares-list').innerHTML = skeletonSessions(3)
    $('shares-empty').hidden = true
  }
  await loadShares()
  renderShares()
}

function renderShares() {
  const box = $('shares-list')
  box.innerHTML = ''
  const items = S.shares
  $('shares-empty').hidden = items.length > 0
  if (!items.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = item.sessionId

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'arch-title'
    t.textContent = item.title || '未命名对话'
    const m = document.createElement('span')
    m.className = 'arch-meta'
    m.textContent = [shareViewText(item), daysLeft(item.expiresAt)].filter(Boolean).join(' · ')
    main.append(t, m)
    // 点行打开的是链接本身（浮层里能看到、能复制），不是会话
    main.addEventListener('click', () => {
      openSheet([
        { label: '复制链接', desc: shareLinkOf(item.path), onClick: () => void copyTextWith(shareLinkOf(item.path), '链接已复制') },
        { label: '停止分享', danger: true, onClick: () => void stopShare({ id: item.sessionId }) },
        { label: '取消', cancel: true, onClick: () => {} },
      ], { head: { icon: ICON_MENU_SHARE, title: item.title || '未命名对话' } })
    })

    const stop = document.createElement('button')
    stop.type = 'button'
    stop.className = 'arch-restore'
    stop.textContent = '停止'
    stop.addEventListener('click', () => void stopShare({ id: item.sessionId }))

    row.append(main, stop)
    wrap.append(row)
  }
}

/** 抽屉「更多」：放不进五项里的入口，一次性摊开，不再往抽屉里堆行 */
/* ── 定时任务：看现状 + 暂停/继续/取消/编辑/删除；复杂规则仍交给对话 ── *//* ── 定时任务：看现状 + 暂停/继续/取消/编辑/删除；复杂规则仍交给对话 ── */
const SCHEDULE_STATE = {
  active: { text: '待执行', tone: '' },
  paused: { text: '已暂停', tone: 'is-idle' },
  running: { text: '执行中', tone: 'is-live' },
  done: { text: '已完成', tone: 'is-idle' },
  error: { text: '出错', tone: 'is-bad' },
  cancelled: { text: '已取消', tone: 'is-idle' },
}

/** 副行：还跑的那种给"下次什么时候"，停下来的那种直接给状态 */
function scheduleSub(item) {
  const state = SCHEDULE_STATE[item?.status] || { text: item?.status || '' }
  if (item?.status === 'active' && item.nextRunLocal) return `下次 ${item.nextRunLocal}`
  if (item?.status === 'running') return '正在跑，跑完会写回这条会话'
  if (item?.status === 'error') return item.lastError ? `出错 · ${String(item.lastError).slice(0, 50)}` : '出错'
  return state.text
}

async function loadSchedules() {
  try {
    const data = await api('/api/schedules')
    S.schedules = Array.isArray(data?.schedules) ? data.schedules : []
  } catch {
    S.schedules = []
  }
  return S.schedules
}

async function openSchedules() {
  showScreen('schedules')
  if (!S.schedules.length) {
    $('schedules-list').innerHTML = skeletonSessions(3)
    $('schedules-empty').hidden = true
  }
  await loadSchedules()
  renderSchedules()
}

function renderSchedules() {
  const box = $('schedules-list')
  box.innerHTML = ''
  const items = S.schedules
  $('schedules-empty').hidden = items.length > 0
  if (!items.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = item.id

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'arch-title'
    t.textContent = item.title || '未命名定时任务'
    const m = document.createElement('span')
    m.className = 'arch-meta'
    m.textContent = scheduleSub(item)
    main.append(t, m)
    main.addEventListener('click', () => {
      const actions = []
      if (item.status === 'active') actions.push({ label: '暂停', onClick: () => void scheduleAction(item, 'pause') })
      if (item.status === 'paused') actions.push({ label: '继续', onClick: () => void scheduleAction(item, 'resume') })
      // 间隔类（每 N 分钟这种）在手机端这张表单里表达不出来，不给编辑入口，免得把规则改坏
      if (item.mode !== 'interval' && item.status !== 'running') {
        actions.push({ label: '编辑', onClick: () => openScheduleEdit(item) })
      }
      if (item.sessionId) {
        actions.push({ label: '看它写到哪', onClick: () => void openChat(item.sessionId) })
      }
      if (item.status !== 'cancelled' && item.status !== 'running') {
        actions.push({ label: '取消这个任务', onClick: () => void scheduleAction(item, 'cancel') })
      }
      actions.push({ label: '删除这条', danger: true, onClick: () => void deleteScheduleItem(item) })
      actions.push({ label: '取消', cancel: true, onClick: () => {} })
      openSheet(actions, { head: { icon: ICON_MENU_CLOCK, title: item.title || '定时任务' } })
    })

    row.append(main)

    // 行尾那一格：能停的那两种给一个直接动作，别的留空
    if (item.status === 'active' || item.status === 'paused') {
      const act = document.createElement('button')
      act.type = 'button'
      act.className = 'arch-restore'
      act.textContent = item.status === 'active' ? '暂停' : '继续'
      act.addEventListener('click', () => void scheduleAction(item, item.status === 'active' ? 'pause' : 'resume'))
      row.append(act)
    }

    wrap.append(row)
  }
}

async function scheduleAction(item, action) {
  try {
    await api(`/api/schedules/${encodeURIComponent(item.id)}/${action}`, { method: 'POST' })
    const label = action === 'pause' ? '已暂停' : action === 'resume' ? '已继续' : '已取消'
    toast(label)
    await loadSchedules()
    renderSchedules()
  } catch (err) {
    toast(err.message || '没成功')
  }
}

/** 真删一条：和「取消」不同，取消只是停下留着记录，删掉就再也翻不到了 */
async function deleteScheduleItem(item) {
  try {
    await api(`/api/schedules/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    toast('已删除')
    await loadSchedules()
    renderSchedules()
  } catch (err) {
    toast(err.message || '没删成')
  }
}

/* ── 新建 / 编辑定时任务：手机端只做每天 / 每周 / 一次三种，间隔类仍交给对话 ── */
function nsDateInput() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 把服务端的 rule 折回这五个控件能表达的形态 */
function scheduleFormOf(item) {
  const rule = item?.rule || {}
  const st = { mode: rule.mode === 'weekly' || rule.mode === 'once' ? rule.mode : 'daily', time: '09:00', days: [1], date: nsDateInput() }
  if (rule.mode === 'once' && rule.at) {
    const at = String(rule.at)
    if (at.slice(0, 10)) st.date = at.slice(0, 10)
    if (at.slice(11, 16)) st.time = at.slice(11, 16)
  } else if (rule.time) {
    st.time = String(rule.time)
  }
  if (Array.isArray(rule.days) && rule.days.length) st.days = rule.days.map(Number).sort((a, b) => a - b)
  return st
}

/** 多行框跟着内容长，最多到 CSS 里的 160 上限 */
function nsAutosize() {
  const box = $('ns-prompt')
  if (!box) return
  box.style.height = 'auto'
  box.style.height = `${Math.min(Math.max(box.scrollHeight, 72), 160)}px`
}

function openScheduleNew() {
  S.scheduleEdit = null
  S.newSchedule = { mode: 'daily', time: '09:00', days: [1], date: nsDateInput() }
  $('ns-prompt').value = ''
  const err = $('ns-err')
  err.hidden = true
  err.textContent = ''
  showScreen('schedule-new')
  renderScheduleNew()
  setTimeout(() => { try { $('ns-prompt').focus() } catch { /* ignore */ } }, 80)
}

function openScheduleEdit(item) {
  S.scheduleEdit = { id: item.id, status: item.status }
  S.newSchedule = scheduleFormOf(item)
  $('ns-prompt').value = item.prompt || item.title || ''
  const err = $('ns-err')
  err.hidden = true
  err.textContent = ''
  showScreen('schedule-new')
  renderScheduleNew()
}

function renderScheduleNew() {
  const st = S.newSchedule || { mode: 'daily', time: '09:00', days: [1], date: nsDateInput() }
  const editing = !!S.scheduleEdit
  $('ns-title').textContent = editing ? '编辑定时任务' : '新建定时任务'
  $('ns-submit').textContent = editing ? '保存' : '创建'
  for (const b of $('ns-mode').querySelectorAll('button[data-mode]')) {
    b.classList.toggle('is-on', b.dataset.mode === st.mode)
  }
  $('ns-days-row').hidden = st.mode !== 'weekly'
  $('ns-date-row').hidden = st.mode !== 'once'
  for (const b of $('ns-days').querySelectorAll('button[data-day]')) {
    b.classList.toggle('is-on', (st.days || []).includes(Number(b.dataset.day)))
  }
  $('ns-time').value = st.time
  $('ns-date').value = st.date
  nsAutosize()
}

function nsBind() {
  $('btn-schedules-new').addEventListener('click', openScheduleNew)
  $('btn-schedule-new-back').addEventListener('click', () => {
    S.scheduleEdit = null
    showScreen('schedules')
    renderSchedules()
  })
  $('ns-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]')
    if (!b) return
    S.newSchedule.mode = b.dataset.mode
    renderScheduleNew()
  })
  $('ns-days').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-day]')
    if (!b) return
    const day = Number(b.dataset.day)
    const days = S.newSchedule.days || []
    const at = days.indexOf(day)
    if (at >= 0) { if (days.length > 1) days.splice(at, 1) } else days.push(day)
    S.newSchedule.days = days.sort((x, y) => x - y)
    renderScheduleNew()
  })
  $('ns-time').addEventListener('change', () => { S.newSchedule.time = $('ns-time').value || '09:00' })
  $('ns-date').addEventListener('change', () => { S.newSchedule.date = $('ns-date').value || nsDateInput() })
  $('ns-prompt').addEventListener('input', () => nsAutosize())
  $('ns-submit').addEventListener('click', () => void submitScheduleNew())
}

async function submitScheduleNew() {
  const st = S.newSchedule || {}
  const prompt = ($('ns-prompt').value || '').trim()
  const err = $('ns-err')
  const fail = (msg) => {
    err.textContent = msg
    err.hidden = false
    return undefined
  }
  err.hidden = true
  if (!prompt) return fail('先写清楚要做什么')

  // 服务端只认 dingtalk / web 两种投递通道；手机端建的按网页任务走，
  // 到点由服务端开一条网页会话执行、结果写回那条会话
  const body = { prompt, title: prompt.slice(0, 24), channel: 'web', timezone: 'Asia/Shanghai' }
  if (st.mode === 'weekly') {
    body.mode = 'weekly'
    body.time = st.time
    body.days = (st.days && st.days.length ? st.days : [1]).join(',')
  } else if (st.mode === 'once') {
    body.mode = 'once'
    body.at = `${st.date || nsDateInput()}T${st.time || '09:00'}`
  } else {
    body.mode = 'daily'
    body.time = st.time
  }

  // 已经结束（完成/失败/取消）的任务，服务端要求带 activate 才允许保存并重新启用
  const editing = S.scheduleEdit || null
  if (editing && ['done', 'error', 'cancelled'].includes(editing.status)) body.activate = true

  const btn = $('ns-submit')
  btn.disabled = true
  try {
    await api(editing ? `/api/schedules/${encodeURIComponent(editing.id)}` : '/api/schedules', {
      method: editing ? 'PATCH' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    toast(editing ? '已保存' : '已创建')
    S.scheduleEdit = null
    S.schedules = []
    showScreen('schedules')
    await openSchedules()
  } catch (e) {
    fail(e.message || (editing ? '没保存' : '没建成'))
  } finally {
    btn.disabled = false
  }
}

/* ── 插件·技能：本人装的那几个，能启停；安装与卸载仍在桌面端 ── */
function pluginState(plugin) {
  if (!plugin?.valid) return { text: '异常', tone: 'is-bad' }
  if (!plugin?.enabled) return { text: '已停用', tone: 'is-idle' }
  return { text: '', tone: '' }
}

async function loadPlugins() {
  try {
    const data = await api('/api/my/plugins')
    S.plugins = Array.isArray(data?.plugins) ? data.plugins : []
  } catch {
    S.plugins = []
  }
  return S.plugins
}

/** 读取并清理回调 302 带回的连接器授权标记；非标记路径返回 null，避免刷新重复触发 */
function consumeConnectorReturnQuery() {
  const params = new URLSearchParams(location.search)
  const status = params.get('connector-oauth')
  if (status !== 'connected' && status !== 'error') return null
  const result = { status, provider: params.get('provider') || '', msg: params.get('msg') || '' }
  params.delete('connector-oauth')
  params.delete('provider')
  params.delete('msg')
  const qs = params.toString()
  history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''))
  return result
}

async function loadConnectors() {
  try {
    const data = await api('/api/connectors')
    S.connectors = Array.isArray(data?.connectors) ? data.connectors : []
  } catch {
    S.connectors = []
  }
  return S.connectors
}

async function openPlugins() {
  showScreen('plugins')
  const tab = S.plugTab === 'skills' ? 'skills' : S.plugTab === 'connectors' ? 'connectors' : S.plugTab === 'experts' ? 'experts' : 'plugins'
  $('plugins-tabs').querySelectorAll('button[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === tab))
  const addAny = $('btn-add-any')
  if (addAny) {
    if (tab === 'connectors') {
      addAny.hidden = true
    } else {
      addAny.hidden = false
      // §259 页头只放图标：文案写进 aria-label，别覆盖掉里面的 svg
      addAny.setAttribute('aria-label', tab === 'skills' ? '安装技能' : '安装插件')
      addAny.dataset.kind = tab === 'skills' ? 'skill' : 'plugin'
    }
  }
  // §269 页头放大镜：三个页签都在「+」左边，文案跟着页签走
  const searchAny = $('btn-search-any')
  if (searchAny) {
    const label = tab === 'skills' ? '搜索技能市场' : tab === 'connectors' ? '搜索外部 MCP 服务' : '搜索插件市场'
    searchAny.setAttribute('aria-label', label)
  }
  $('plugins-pane').hidden = tab !== 'plugins'
  $('skills-pane').hidden = tab !== 'skills'
  $('connectors-pane').hidden = tab !== 'connectors'
  $('experts-pane').hidden = tab !== 'experts'
  if (tab === 'skills') {
    clearMarket('skill')
    if (!S.skills.length) $('skills-list').innerHTML = skeletonSessions(3)
    $('skills-empty').hidden = true
    bindEmptyAdd('skills-empty-add', 'skill')
    await loadSkills()
    renderSkills()
    return
  }
  if (tab === 'connectors') {
    if (!S.connectors.length) $('connectors-list').innerHTML = skeletonSessions(3)
    $('connectors-empty').hidden = true
    const connTabs = $('conn-tabs')
    if (connTabs) connTabs.querySelectorAll('button[data-conn-tab]').forEach((x) => x.classList.toggle('is-on', x.dataset.connTab === S.connTab))
    syncConnPanes()
    await loadConnectors()
    renderConnectors()
    if (S.connTab === 'installed') return
    if (S.connMarket.length) {
      renderConnectorMarket()
      return
    }
    $('connectors-market-list').innerHTML = skeletonSessions(3)
    await loadConnMarket()
    return
  }
  if (tab === 'experts') {
    clearMarket('expert')
    if (!S.market.expert.length) {
      $('experts-list').innerHTML = skeletonSessions(3)
      await searchMarket('expert', '')
    }
    renderExpertMarket()
    return
  }
  if (!S.plugins.length) {
    $('plugins-list').innerHTML = skeletonSessions(3)
    $('plugins-empty').hidden = true
  }
  clearMarket('plugin')
  bindEmptyAdd('plugins-empty-add', 'plugin')
  await loadPlugins()
  renderPlugins()
}

/** 空态里那颗按钮和页头按钮走同一个入口，文案也一致 */
function bindEmptyAdd(id, kind) {
  const btn = $(id)
  if (!btn) return
  btn.textContent = kind === 'skill' ? '安装技能' : '安装插件'
  btn.onclick = () => (kind === 'skill' ? openSkillAdd() : openPluginAdd())
}

function renderPlugins() {
  const box = $('plugins-list')
  box.innerHTML = ''
  const items = S.plugins
  $('plugins-empty').hidden = items.length > 0
  if (!items.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = item.id

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'arch-title'
    t.textContent = item.name || item.id
    const m = document.createElement('span')
    m.className = 'arch-meta'
    const tools = Array.isArray(item.tools) ? item.tools.length : 0
    const state = pluginState(item)
    // 状态交给行尾那块牌子，副行只说版本与工具数，省得同一句话说两遍
    m.textContent = [`v${item.version || '—'}`, tools ? `${tools} 个工具` : ''].filter(Boolean).join(' · ')
    main.append(t, m)
    main.addEventListener('click', () => openPluginActions(item))

    row.append(main)
    if (state.text) {
      const tag = document.createElement('span')
      tag.className = 'arch-tag'
      tag.textContent = state.text
      row.append(tag)
    }
    wrap.append(row)
  }
}

/* ── 外部市场：检索现成 registry，安装复用既有插件 / 技能链路 ── */
function marketSourceLabel(source) {
  return source === 'github' ? 'GitHub' : source === 'mcp-registry' ? 'MCP' : source === 'mcp-community' ? 'MCP 社区' : source === 'internal' ? '内置' : 'npm'
}

/** 星标数格式化：>=1000 用 k；0 / 缺省返回空串不展示。 */
function starsLabel(stars) {
  const n = Number(stars ?? 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1000) return `★ ${Math.floor(n)}`
  const k = n / 1000
  return `★ ${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
}

/** 结果来自最近快照时的说明；非快照返回空串，不额外占位。 */
function marketSnapshotLabel(meta) {
  if (!meta || !meta.stale) return ''
  const at = Number(meta.fetchedAt ?? 0)
  if (!Number.isFinite(at) || at <= 0) return '外部来源暂时不可用 · 显示最近快照'
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
  return minutes < 1 ? '外部来源暂时不可用 · 显示刚刚的快照' : `外部来源暂时不可用 · 显示 ${minutes} 分钟前的快照`
}

async function searchMarket(kind, q) {
  const keyword = String(q || '').trim()
  // 空词进门也拉一屏热门批次（后端按来源流行度排序），不再强制先输关键词
  const page = kind === 'expert' ? '&limit=60&offset=0' : ''
  try {
    const data = await api(`/api/my/market?kind=${kind}&q=${encodeURIComponent(keyword)}${page}`)
    S.market[kind] = Array.isArray(data?.items) ? data.items : []
    S.marketMeta[kind] = data?.meta ?? null
  } catch {
    S.market[kind] = []
    S.marketMeta[kind] = null
  }
  if (SEARCH.on && SEARCH.kind === kind) renderSearchResults()
}

/** 专家市场加载下一页：只追加外部候选，按已加载条数取 offset。 */
async function loadMoreExperts() {
  const current = S.market.expert || []
  const loaded = current.filter((item) => item.source === 'expert-catalog').length
  try {
    const data = await api(`/api/my/market?kind=expert&q=${encodeURIComponent(SEARCH.q || '')}&limit=60&offset=${loaded}`)
    const more = Array.isArray(data?.items) ? data.items : []
    const seen = new Set(current.map((item) => item.id))
    S.market.expert = [...current, ...more.filter((item) => !seen.has(item.id))]
    S.marketMeta.expert = data?.meta ?? S.marketMeta.expert
    if (SEARCH.on && SEARCH.kind === 'expert') renderSearchResults()
    else renderExpertMarket()
  } catch (err) {
    toast(err?.message ? `加载更多失败：${err.message}` : '加载更多失败')
  }
}

/* §269 搜索收进页头：放大镜在「+」左边，点开是独立一页，插件 / 技能 / 连接器共用同一套 */
const SEARCH = { on: false, kind: 'plugin', q: '' }
const SEARCH_COPY = {
  plugin: { title: '搜索插件市场', empty: '没有找到匹配的插件' },
  skill: { title: '搜索技能市场', empty: '没有找到匹配的技能' },
  connector: { title: '搜索外部 MCP 服务', empty: '没有找到匹配的外部服务' },
  expert: { title: '搜索专家', empty: '没有找到匹配的专家' },
}
let marketTimer = 0

/** 放大镜搜哪一类，跟着当前页签走 */
function plugSearchKind() {
  return S.plugTab === 'skills' ? 'skill' : S.plugTab === 'connectors' ? 'connector' : S.plugTab === 'experts' ? 'expert' : 'plugin'
}

function openPlugSearch() {
  SEARCH.on = true
  SEARCH.kind = plugSearchKind()
  SEARCH.q = ''
  const copy = SEARCH_COPY[SEARCH.kind]
  $('plugsearch-title').textContent = copy.title
  const input = $('plugsearch-input')
  input.value = ''
  input.placeholder = copy.title
  input.setAttribute('aria-label', copy.title)
  $('plugsearch-empty-t').textContent = copy.empty
  S.market[SEARCH.kind] = []
  showScreen('plugsearch')
  renderSearchResults()
  setTimeout(() => input.focus(), 60)
  // 连接器：进来先给一屏最近发布的一批；插件 / 技能等用户给词再查
  if (SEARCH.kind === 'connector') {
    $('plugsearch-list').innerHTML = skeletonSessions(3)
    void searchMarket('connector', '')
  }
}

function closePlugSearch() {
  SEARCH.on = false
  clearTimeout(marketTimer)
  showScreen('plugins')
}

function renderSearchResults() {
  const box = $('plugsearch-list')
  if (!box) return
  const kind = SEARCH.kind
  const items = S.market[kind] || []
  const q = String(SEARCH.q || '').trim()
  box.innerHTML = ''
  const empty = $('plugsearch-empty')
  if (!items.length) {
    // 插件 / 技能还没给词时不摆空态，等用户敲字
    if (kind === 'connector' || q) {
      const t = $('plugsearch-empty-t')
      if (t) t.textContent = q ? SEARCH_COPY[kind].empty : '外部市场暂时连不上'
      if (empty) empty.hidden = false
    } else if (empty) {
      empty.hidden = true
    }
    return
  }
  if (empty) empty.hidden = true
  const snapshotNote = marketSnapshotLabel(S.marketMeta[kind])
  if (snapshotNote) {
    const note = document.createElement('div')
    note.className = 'market-note'
    note.textContent = snapshotNote
    box.append(note)
  }
  const wrap = document.createElement('div')
  wrap.className = 'rows'
  for (const item of items) wrap.append(kind === 'connector' ? connectorMarketRow(item) : kind === 'expert' ? expertMarketRow(item) : marketRow(item))
  if (kind === 'expert') {
    const meta = S.marketMeta && S.marketMeta.expert
    const total = Number(meta && meta.total ? meta.total : 0)
    if (total > 0) {
      const foot = document.createElement('div')
      foot.className = 'arch-more'
      const note = document.createElement('span')
      note.textContent = `已显示 ${items.length} / ${total}`
      foot.append(note)
      if (meta && meta.hasMore) {
        const more = document.createElement('button')
        more.type = 'button'
        more.textContent = '加载更多'
        more.addEventListener('click', () => void loadMoreExperts())
        foot.append(more)
      }
      wrap.append(foot)
    }
  }
  box.append(wrap)
}

/** 市场检索结果的一行：插件 / 技能共用，装没装、能不能装都落在行尾 */
function marketRow(item) {
  const row = document.createElement('div')
  row.className = 'arch-row'
  const main = document.createElement('button')
  main.type = 'button'
  main.className = 'arch-main'
  const t = document.createElement('span')
  t.className = 'arch-title'
  t.textContent = item.title || item.name
  const m = document.createElement('span')
  m.className = 'arch-meta'
  m.textContent = [marketSourceLabel(item.source), item.version ? `v${item.version}` : '', starsLabel(item.stars)].filter(Boolean).join(' · ')
  main.append(t, m)
  row.append(main)
  if (item.installed) {
    const tag = document.createElement('span')
    tag.className = 'arch-tag'
    tag.textContent = '已装'
    row.append(tag)
  } else if (item.source === 'mcp-registry' || item.source === 'mcp-community') {
    if (item.websiteUrl) {
      const a = document.createElement('a')
      a.className = 'arch-act'
      a.href = item.websiteUrl
      a.target = '_blank'
      a.rel = 'noreferrer'
      a.textContent = '官网'
      row.append(a)
    }
  } else {
    const act = document.createElement('button')
    act.className = 'arch-act btn-primary'
    act.type = 'button'
    act.textContent = '安装'
    act.onclick = () => installFromMarket(item)
    row.append(act)
  }
  return row
}

function installFromMarket(item) {
  if (item.kind === 'connector') return
  if (item.kind === 'skill') {
    openSkillAdd()
    if (item.source === 'github') {
      $('sk-repo').value = item.sourceRef
    } else if (item.source === 'npm') {
      $('sk-npm').value = item.sourceRef
    }
    return
  }
  openPluginAdd()
  if (item.source === 'npm') {
    setPluginAddSource('npm')
    $('pa-npm').value = item.sourceRef
  } else if (item.source === 'github') {
    setPluginAddSource('github')
    $('pa-repo').value = item.sourceRef
  }
}

const CONNECTOR_TYPE_MOBILE_LABEL = { mcp: 'MCP 工具服务', bot: '远程专家', im: 'IM 渠道', rest: 'REST 服务', oauth: 'OAuth 授权', context: '企业上下文' }
const CONNECTOR_TYPE_MOBILE_ICON = {
  mcp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="12" cy="12" r="2.4"/></svg>',
  bot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6.5h16A1.5 1.5 0 0 1 21.5 8v6A1.5 1.5 0 0 1 20 15.5H9l-4.5 3.5V15.5H4A1.5 1.5 0 0 1 2.5 14V8A1.5 1.5 0 0 1 4 6.5Z"/><path d="M8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01"/></svg>',
  im: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 20l1.1-5.6A8.5 8.5 0 1 1 21 11.5Z"/></svg>',
  rest: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7.3l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7-.3l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/></svg>',
  oauth: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="3"/><path d="M10.5 12.5 19 4"/><path d="m15 8 3 3"/></svg>',
  context: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5Z"/><path d="M8 9h8M8 13h5"/></svg>',
}
const CONNECTOR_TYPE_ORDER = ['mcp', 'bot', 'im', 'rest', 'oauth', 'context']
const CONNECTOR_VIEW = { item: null }

/** 目录里的状态：没连上的先说「未连接」，连上了才轮到健康度 */
function connectorStateMobile(item) {
  if (item?.connected !== true) return { text: '未连接', tone: 'is-idle' }
  switch (item.health) {
    case 'healthy':
    case 'online':
      return { text: '在线', tone: 'is-ok' }
    case 'degraded':
      return { text: '降级', tone: 'is-warn' }
    case 'offline':
      return { text: '离线', tone: 'is-bad' }
    default:
      return { text: '未知', tone: 'is-idle' }
  }
}

/** 行内第二行：有分类用分类，没有就用接入方式（MCP/Bot 现在没填分类） */
function connectorMeta(item) {
  const tools = Array.isArray(item.tools) ? item.tools.length : 0
  return [item.category || item.transport || '', tools ? `${tools} 个工具` : ''].filter(Boolean).join(' · ')
}

function connectorRow(item) {
  const row = document.createElement('div')
  row.className = 'arch-row'
  row.dataset.id = item.id
  row.dataset.type = item.type || ''

  const icon = document.createElement('span')
  icon.className = 'conn-icon'
  icon.innerHTML = CONNECTOR_TYPE_MOBILE_ICON[item.type] || CONNECTOR_TYPE_MOBILE_ICON.mcp

  const main = document.createElement('button')
  main.type = 'button'
  main.className = 'arch-main'
  main.addEventListener('click', () => openConnector(item))
  const t = document.createElement('span')
  t.className = 'arch-title'
  t.textContent = item.name || item.id
  const desc = String(item.description || '').trim()
  if (desc) {
    const d = document.createElement('span')
    d.className = 'arch-desc'
    d.textContent = desc
    main.append(d)
  }
  const m = document.createElement('span')
  m.className = 'arch-meta'
  m.textContent = connectorMeta(item)
  main.append(t, m)
  row.append(icon, main)

  const state = connectorStateMobile(item)
  const tag = document.createElement('span')
  tag.className = `arch-tag ${state.tone}`
  tag.textContent = state.text
  row.append(tag)

  const chev = document.createElement('span')
  chev.className = 'row-chev'
  chev.textContent = '›'
  row.append(chev)
  return row
}

/** 目录按分类分段：优先后端 category，空则回退类型标签 */
function renderConnectors() {
  const box = $('connectors-list')
  box.innerHTML = ''
  // §269 搜索框搬去页头搜索页了，已安装这一栏就是全部公司连接器
  const list = S.connectors
  const empty = $('connectors-empty')
  const emptyText = $('connectors-empty-t')
  if (emptyText) emptyText.textContent = '还没有接入的连接器'
  empty.hidden = list.length > 0
  if (!list.length) return

  const groups = new Map()
  for (const item of list) {
    const key = item.category || CONNECTOR_TYPE_MOBILE_LABEL[item.type] || item.type
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  const rank = (key) => {
    const first = groups.get(key)?.[0]
    const i = first ? CONNECTOR_TYPE_ORDER.indexOf(first.type) : -1
    return i === -1 ? CONNECTOR_TYPE_ORDER.length : i
  }
  for (const key of [...groups.keys()].sort((a, b) => rank(a) - rank(b))) {
    const head = document.createElement('h3')
    head.className = 'grp-title'
    head.textContent = key
    const rows = document.createElement('div')
    rows.className = 'rows'
    const group = groups.get(key).slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh'))
    for (const item of group) rows.append(connectorRow(item))
    box.append(head, rows)
  }
}

/* §268 连接器两个 Tab 各管一边：市场 = 外面市场的连接器（服务端代理 MCP Registry），
   已安装 = 公司已接入的连接器（含还没连上的，从详情里去连）。两边的列表不再挤在同一屏。 */
function syncConnPanes() {
  const market = S.connTab !== 'installed'
  if ($('connectors-market-pane')) $('connectors-market-pane').hidden = !market
  if ($('connectors-installed-pane')) $('connectors-installed-pane').hidden = market
  $('connectors-empty').hidden = true
}

/** §269 市场页那一批走自己的缓存：搜索页按词查的结果不能把市场页冲掉 */
async function loadConnMarket() {
  let items = []
  let meta = null
  try {
    const data = await api('/api/my/market?kind=connector&q=')
    items = Array.isArray(data?.items) ? data.items : []
    meta = data?.meta ?? null
  } catch {
    items = []
    meta = null
  }
  S.connMarket = items
  S.connMarketMeta = meta
  renderConnectorMarket()
}

function connectorMarketRow(item) {
  const site = String(item.websiteUrl || '').trim()
  const row = document.createElement('div')
  row.className = 'arch-row'
  row.dataset.id = item.id

  const icon = document.createElement('span')
  icon.className = 'conn-icon'
  icon.innerHTML = CONNECTOR_TYPE_MOBILE_ICON.mcp

  const main = document.createElement('button')
  main.type = 'button'
  main.className = 'arch-main'
  if (site) main.addEventListener('click', () => window.open(site, '_blank', 'noreferrer'))
  const t = document.createElement('span')
  t.className = 'arch-title'
  t.textContent = item.title || item.name || item.id
  main.append(t)
  const desc = String(item.description || '').trim()
  if (desc) {
    const d = document.createElement('span')
    d.className = 'arch-desc'
    d.textContent = desc
    main.append(d)
  }
  const m = document.createElement('span')
  m.className = 'arch-meta'
  m.textContent = ['MCP', item.version ? `v${item.version}` : '', starsLabel(item.stars)].filter(Boolean).join(' · ')
  main.append(m)
  row.append(icon, main)

  if (item.installed) {
    const tag = document.createElement('span')
    tag.className = 'arch-tag'
    tag.textContent = '已接入'
    row.append(tag)
  } else if (item.endpoint) {
    const btn = document.createElement('button')
    btn.className = 'arch-act btn-primary'
    btn.type = 'button'
    btn.textContent = '接入'
    btn.addEventListener('click', () => void installPersonalMcp(item))
    row.append(btn)
  } else if (site) {
    const a = document.createElement('a')
    a.className = 'arch-act'
    a.href = site
    a.target = '_blank'
    a.rel = 'noreferrer'
    a.textContent = '官网'
    row.append(a)
  }
  return row
}

function renderConnectorMarket() {
  const box = $('connectors-market-list')
  if (!box) return
  box.innerHTML = ''
  const items = S.connMarket || []
  const empty = $('connectors-empty')
  const emptyText = $('connectors-empty-t')
  if (emptyText) emptyText.textContent = '外部市场暂时连不上'
  empty.hidden = items.length > 0
  if (!items.length) return
  const snapshotNote = marketSnapshotLabel(S.connMarketMeta)
  if (snapshotNote) {
    const note = document.createElement('div')
    note.className = 'market-note'
    note.textContent = snapshotNote
    box.append(note)
  }
  const wrap = document.createElement('div')
  wrap.className = 'rows'
  for (const item of items) wrap.append(connectorMarketRow(item))
  box.append(wrap)
}

function expertMarketRow(item) {
  const row = document.createElement('div')
  row.className = 'arch-row'
  row.dataset.id = item.id
  const main = document.createElement('div')
  main.className = 'arch-main'
  const t = document.createElement('span')
  t.className = 'arch-title'
  t.textContent = item.name || item.id
  main.append(t)
  const desc = String(item.description || '').trim()
  if (desc) {
    const d = document.createElement('span')
    d.className = 'arch-desc'
    d.textContent = desc
    main.append(d)
  }
  const m = document.createElement('span')
  m.className = 'arch-meta'
  m.textContent = item.author || ''
  main.append(m)
  row.append(main)

  const key = item.sourceRef || ''
  const isPersonal = item.id.startsWith('tmpl:u:')
  const isTemplate = item.id.startsWith('tmpl:')
  if (item.source === 'expert-catalog') {
    // 外部提示词索引候选：采用后成为本人个人级模板，可按个人模板解除；
    // 索引侧改过提示词时（updateAvailable）先给"更新"，一键换成索引当前版本。
    if (item.updateAvailable) {
      const upd = document.createElement('button')
      upd.className = 'arch-act btn-primary'
      upd.type = 'button'
      upd.textContent = '更新'
      upd.addEventListener('click', () => void refreshCatalogExpert(item.id))
      row.append(upd)
    }
    const btn = document.createElement('button')
    btn.className = item.installed ? 'arch-act' : 'arch-act btn-primary'
    btn.type = 'button'
    btn.textContent = item.installed ? '解除' : '采用'
    btn.addEventListener('click', () =>
      void (item.installed ? removePersonalExpert(key) : adoptCatalogExpert(item.id)),
    )
    row.append(btn)
  } else if (isPersonal) {
    const btn = document.createElement('button')
    btn.className = 'arch-act'
    btn.type = 'button'
    btn.textContent = '解除'
    btn.addEventListener('click', () => void removePersonalExpert(key))
    row.append(btn)
  } else if (isTemplate) {
    if (item.installed) {
      const tag = document.createElement('span')
      tag.className = 'arch-tag'
      tag.textContent = '已采用'
      row.append(tag)
    } else {
      const btn = document.createElement('button')
      btn.className = 'arch-act btn-primary'
      btn.type = 'button'
      btn.textContent = '采用'
      btn.addEventListener('click', () => void adoptPersonalExpert(key))
      row.append(btn)
    }
  } else {
    const tag = document.createElement('span')
    tag.className = 'arch-tag'
    tag.textContent = '已可用'
    row.append(tag)
  }
  return row
}

async function adoptPersonalExpert(key) {
  if (!key) return
  try {
    await api('/api/my/experts/templates/adopt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ templateKey: key }),
    })
    await searchMarket('expert', '')
    renderExpertMarket()
  } catch {
    toast('采用专家模板失败')
  }
}

/** 采用外部索引候选：只传 id，正文由服务端回索引取。 */
async function adoptCatalogExpert(id) {
  if (!id) return
  try {
    await api('/api/my/experts/catalog/adopt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    await searchMarket('expert', '')
    renderExpertMarket()
  } catch {
    toast('采用专家失败')
  }
}

/** 已采用的索引候选跟随远端更新：只刷新本人真正采用过的条目。 */
async function refreshCatalogExpert(id) {
  if (!id) return
  try {
    const data = await api('/api/my/experts/catalog/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [id] }),
    })
    toast(data?.count ? '已更新为索引当前版本' : '索引版本未变')
    await searchMarket('expert', '')
    renderExpertMarket()
  } catch (err) {
    toast(err?.message ? `更新失败：${err.message}` : '更新失败')
  }
}

/** 批量收录：把当前列表里还没采用的外部候选一次收进来（服务端复核去重，上限 50）。 */
async function adoptCatalogBatch(ids) {
  if (!ids.length) return
  try {
    const data = await api('/api/my/experts/catalog/adopt-batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
    const already = (data?.skipped || []).filter((item) => item.reason === 'already').length
    toast(`收录 ${data?.count ?? 0} 位${already ? `，${already} 位已存在` : ''}`)
    await searchMarket('expert', '')
    renderExpertMarket()
  } catch (err) {
    toast(err?.message ? `批量收录失败：${err.message}` : '批量收录失败')
  }
}

async function removePersonalExpert(key) {
  if (!key) return
  try {
    await api(`/api/my/experts/templates/${encodeURIComponent(key)}`, { method: 'DELETE' })
    await searchMarket('expert', '')
    renderExpertMarket()
  } catch {
    toast('解除专家模板失败')
  }
}

async function importExpertTemplate(payload) {
  try {
    const res = await api('/api/my/experts/templates/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    await searchMarket('expert', '')
    renderExpertMarket()
    const count = Number(res?.count ?? 1)
    toast(count > 1 ? `已导入 ${count} 位专家` : '已导入 1 位专家')
    return true
  } catch (e) {
    toast(e && e.message ? e.message : '导入失败，请检查模板内容')
    return false
  }
}

function openExpertImportModal() {
  const mask = document.createElement('div')
  mask.className = 'expert-import-mask'
  mask.innerHTML = `<div class="expert-import-card" role="dialog" aria-modal="true" aria-label="导入专家模板">
    <div class="expert-import-head"><span>导入专家模板</span><button type="button" class="expert-import-x" aria-label="关闭">×</button></div>
    <div class="expert-import-tabs">
      <button type="button" class="expert-import-tab is-on" data-mode="json">粘贴内容</button>
      <button type="button" class="expert-import-tab" data-mode="url">链接</button>
    </div>
    <textarea class="expert-import-area" data-pane="json" rows="8" placeholder='{"name":"角色名","description":"职责","prompt":"角色提示词","skills":["技能"],"tools":["工具 id"]}'></textarea>
    <div class="expert-import-file-row" data-pane="json"><button type="button" class="expert-import-file-btn">选择本地文件</button><input type="file" class="expert-import-file-input" accept=".json,.jsonl,.md,.markdown,.csv,.tsv,.txt,application/json,text/markdown,text/csv,text/plain" hidden /></div>
    <input class="expert-import-url" data-pane="url" type="url" hidden placeholder="https://example.com/agent.json" />
    <div class="expert-import-err" hidden></div>
    <div class="expert-import-foot">
      <button type="button" class="expert-import-cancel">取消</button>
      <button type="button" class="btn-primary expert-import-save">导入</button>
    </div>
  </div>`
  document.body.append(mask)
  const area = mask.querySelector('[data-pane="json"]')
  const fileRow = mask.querySelector('.expert-import-file-row')
  const fileInput = mask.querySelector('.expert-import-file-input')
  const fileBtn = mask.querySelector('.expert-import-file-btn')
  const urlInput = mask.querySelector('[data-pane="url"]')
  const err = mask.querySelector('.expert-import-err')
  const close = () => mask.remove()
  const closeBtn = mask.querySelector('.expert-import-x')
  const cancelBtn = mask.querySelector('.expert-import-cancel')
  const saveBtn = mask.querySelector('.expert-import-save')
  let mode = 'json'
  /** 本地文件名：服务端按后缀识别 Markdown / CSV / JSONL。 */
  let sourceFileName = ''
  const tabs = mask.querySelectorAll('.expert-import-tab')
  const setMode = (next) => {
    mode = next
    tabs.forEach((t) => t.classList.toggle('is-on', t.dataset.mode === next))
    area.hidden = mode !== 'json'
    fileRow.hidden = mode !== 'json'
    urlInput.hidden = mode !== 'url'
    ;(mode === 'json' ? area : urlInput).focus()
  }
  tabs.forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)))
  closeBtn.addEventListener('click', close)
  cancelBtn.addEventListener('click', close)
  mask.addEventListener('click', (e) => { if (e.target === mask) close() })
  fileBtn.addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0]
    fileInput.value = ''
    if (!file) return
    if (file.size > 1_000_000) {
      err.hidden = false
      err.textContent = '文件过大（限 1MB）'
      return
    }
    let text
    try {
      text = await file.text()
    } catch {
      err.hidden = false
      err.textContent = '读取文件失败'
      return
    }
    sourceFileName = file.name
    area.value = text
    setMode('json')
    err.hidden = true
  })
  area.focus()
  saveBtn.addEventListener('click', async () => {
    let payload
    if (mode === 'url') {
      const u = String(urlInput.value || '').trim()
      if (!u) {
        err.hidden = false
        err.textContent = '请填写模板链接'
        return
      }
      payload = { url: u }
    } else {
      const raw = String(area.value || '').trim()
      if (!raw) {
        err.hidden = false
        err.textContent = '请先粘贴或载入模板内容'
        return
      }
      // 服务端识别 JSON / Markdown / CSV / 纯文本，前端只交原文。
      payload = { text: raw, ...(sourceFileName ? { filename: sourceFileName } : {}) }
    }
    const ok = await importExpertTemplate(payload)
    if (ok) close()
  })
}

function renderExpertMarket() {
  const box = $('experts-list')
  if (!box) return
  box.innerHTML = ''
  const items = S.market.expert || []
  $('experts-empty').hidden = items.length > 0
  const wrap = document.createElement('div')
  wrap.className = 'rows'
  const importRow = document.createElement('button')
  importRow.type = 'button'
  importRow.className = 'arch-row expert-import-row'
  importRow.innerHTML = '<span class="arch-main"><span class="arch-title">导入模板</span><span class="arch-desc">粘贴约定 JSON，生成个人专家</span></span>'
  importRow.addEventListener('click', () => openExpertImportModal())
  wrap.append(importRow)
  const bulkIds = items
    .filter((item) => item.source === 'expert-catalog' && !item.installed)
    .map((item) => item.id)
    .slice(0, 50)
  if (bulkIds.length) {
    const bulkRow = document.createElement('button')
    bulkRow.type = 'button'
    bulkRow.className = 'arch-row expert-import-row'
    bulkRow.innerHTML = `<span class="arch-main"><span class="arch-title">批量收录</span><span class="arch-desc">当前列表 ${bulkIds.length} 位</span></span>`
    bulkRow.addEventListener('click', () => void adoptCatalogBatch(bulkIds))
    wrap.append(bulkRow)
  }
  for (const item of items) wrap.append(expertMarketRow(item))
  const meta = S.marketMeta && S.marketMeta.expert
  const total = Number(meta && meta.total ? meta.total : 0)
  if (total > 0) {
    const foot = document.createElement('div')
    foot.className = 'arch-more'
    const note = document.createElement('span')
    note.textContent = `已显示 ${items.length} / ${total}`
    foot.append(note)
    if (meta && meta.hasMore) {
      const more = document.createElement('button')
      more.type = 'button'
      more.textContent = '加载更多'
      more.addEventListener('click', () => void loadMoreExperts())
      foot.append(more)
    }
    wrap.append(foot)
  }
  box.append(wrap)
}

function openConnector(item) {
  CONNECTOR_VIEW.item = item
  showScreen('connector')
  renderConnector()
}

/** 连接器详情：桌面对应的是右栏 ConnectorDetail，这里只放接口真给回来的字段 */
function renderConnector() {
  const item = CONNECTOR_VIEW.item
  if (!item) return
  const tools = Array.isArray(item.tools) ? item.tools : []
  const state = connectorStateMobile(item)
  const typeLabel = CONNECTOR_TYPE_MOBILE_LABEL[item.type] || item.type
  $('connector-title').textContent = item.name || item.id
  $('connector-sub').textContent = [typeLabel, state.text, tools.length ? `${tools.length} 个工具` : ''].filter(Boolean).join(' · ')

  const intro = $('connector-intro')
  const desc = String(item.description || '').trim()
  intro.hidden = !desc
  intro.textContent = desc

  const box = $('connector-tools')
  box.innerHTML = ''
  $('connector-tools-title').hidden = tools.length === 0
  for (const tool of tools) {
    const row = document.createElement('div')
    row.className = 'tool-row'
    const name = document.createElement('div')
    name.className = 'tool-name'
    name.textContent = tool.name || tool.toolId || ''
    row.append(name)
    const desc = String(tool.description || '').trim()
    if (desc) {
      const d = document.createElement('div')
      d.className = 'tool-desc'
      d.textContent = desc
      row.append(d)
    }
    box.append(row)
  }

  const info = $('connector-info')
  info.innerHTML = ''
  for (const [k, v] of [['标识', item.id], ['类型', typeLabel], ['接入方式', item.transport || '—'], ['状态', state.text]]) {
    const line = document.createElement('div')
    line.className = 'kv-row'
    const kk = document.createElement('span')
    kk.className = 'kv-k'
    kk.textContent = k
    const vv = document.createElement('span')
    vv.className = 'kv-v'
    vv.textContent = String(v)
    line.append(kk, vv)
    info.append(line)
  }

  const accounts = Array.isArray(item.accounts) ? item.accounts : []
  const accountsBox = $('connector-accounts')
  const accountsTitle = $('connector-accounts-title')
  accountsBox.innerHTML = ''
  accountsTitle.hidden = accounts.length === 0
  for (const account of accounts) {
    const row = document.createElement('div')
    row.className = 'conn-account'
    const main = document.createElement('div')
    main.className = 'conn-account-main'
    const name = document.createElement('span')
    name.className = 'conn-account-name'
    name.textContent = account.externalAccountName || account.externalAccountId
    const pill = document.createElement('span')
    pill.className = `conn-health ${account.status === 'active' ? 'is-ok' : 'is-warn'}`
    pill.textContent = account.status === 'active' ? '已连接' : '已过期'
    main.append(name, pill)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'conn-action'
    btn.textContent = '解绑'
    btn.addEventListener('click', () => revokeConnector(item, account.id))
    row.append(main, btn)
    accountsBox.append(row)
  }

  const actions = $('connector-actions')
  actions.innerHTML = ''
  const canRevoke = item.type === 'oauth' && item.connected === true && accounts.length > 0
  const canRevokeMcp = item.type === 'mcp' && item.personal === true
  // OAuth 类还没连上时给「连接」（走 connectConnector 取授权地址）；MCP 的接入在市场行走 installPersonalMcp
  const canConnect = item.type === 'oauth' && item.connected !== true
  if (canConnect) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'conn-action is-primary'
    btn.textContent = '连接'
    btn.addEventListener('click', () => connectConnector(item))
    actions.append(btn)
  }
  if (canRevokeMcp) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'conn-action'
    btn.textContent = '解绑'
    btn.addEventListener('click', () => void removePersonalMcp(item))
    actions.append(btn)
  }
  if (canRevoke && accounts.length === 1) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'conn-action'
    btn.textContent = '解绑连接'
    btn.addEventListener('click', () => {
      const first = accounts[0]
      if (first) void revokeConnector(item, first.id)
    })
    actions.append(btn)
  }
}

/** 员工个人接入远程 MCP；成功重拉目录与市场，失败内部消化 */
async function installPersonalMcp(item) {
  if (!item?.endpoint) { toast('该服务暂不支持直接接入', { top: true }); return }
  try {
    await api('/api/my/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: item.title || item.name,
        transport: item.transport || 'http',
        endpoint: item.endpoint,
        authType: item.authType || 'none',
        enabled: true,
      }),
    })
    toast('已接入')
    await loadConnectors()
    await loadConnMarket()
    renderConnectors()
  } catch (err) {
    toast(err?.message || '接入失败', { top: true })
  }
}

/** 解绑本人名下一个 MCP；确认后调 DELETE，成功重拉目录与详情 */
async function removePersonalMcp(item) {
  openSheet([
    {
      label: '解绑服务',
      danger: true,
      onClick: async () => {
        try {
          await api(`/api/my/mcp/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
          toast('已解绑')
          await loadConnectors()
          renderConnector()
        } catch (err) {
          toast(err?.message || '解绑失败', { top: true })
        }
      },
    },
    { label: '取消', cancel: true, onClick: () => {} },
  ], { head: { title: item.name || item.id } })
}

/** 发起 OAuth 授权：取授权页地址后走宿主外链打开，回调 302 回到 app.html 由 boot 检测刷新目录 */
async function connectConnector(item) {
  try {
    const data = await api(`/api/connector-connections/oauth/authorize?connectorId=${encodeURIComponent(item.id)}&returnTo=${encodeURIComponent('/app.html')}`)
    const url = data?.authorizeUrl
    if (!url) { toast('未取得授权地址', { top: true }); return }
    if (!openExternal(url)) location.href = url
    toast('请在授权页完成连接')
  } catch (err) {
    toast(err?.message || '发起连接失败', { top: true })
  }
}

/** 解绑当前员工名下的一条 OAuth 连接；成功后重拉目录并刷新详情，失败内部消化 */
async function revokeConnector(item, accountId) {
  if (!accountId) return
  openSheet([
    {
      label: '解绑连接',
      danger: true,
      onClick: async () => {
        try {
          await api(`/api/connector-connections/${encodeURIComponent(accountId)}`, { method: 'DELETE' })
          toast('已解绑')
          await loadConnectors()
          renderConnector()
        } catch (err) {
          toast(err?.message || '解绑失败', { top: true })
        }
      },
    },
    { label: '取消', cancel: true, onClick: () => {} },
  ], { head: { title: item.name || item.id } })
}

/** 启停走 POST /api/my/plugins/:id/state，返回后重拉一次，让「1/2 在用」与行尾牌子一起变 */
async function pluginToggle(item, enabled) {
  try {
    await api(`/api/my/plugins/${encodeURIComponent(item.id)}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
    toast(enabled ? '已启用' : '已停用')
    await loadPlugins()
    const fresh = S.plugins.find((p) => p.id === item.id)
    if (fresh && PLUGIN_VIEW.item?.id === fresh.id) {
      PLUGIN_VIEW.item = fresh
      renderPlugin()
    }
    renderPlugins()
  } catch (err) {
    toast(err.message || '没切成')
  }
}

/** 重新加载：服务端只有 state 接口会重建宿主，按当前启停值再提交一次等于让宿主重载工具 */
async function pluginReload(item) {
  try {
    await api(`/api/my/plugins/${encodeURIComponent(item.id)}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: !!item.enabled }),
    })
    await loadPlugins()
    const fresh = S.plugins.find((p) => p.id === item.id)
    if (fresh && PLUGIN_VIEW.item?.id === fresh.id) {
      PLUGIN_VIEW.item = fresh
      renderPlugin()
    }
    renderPlugins()
    const idle = Array.isArray(fresh?.tools) ? fresh.tools.filter((t) => t.available === false).length : 0
    toast(idle ? `还有 ${idle} 个工具不可用` : '已重新加载')
  } catch (err) {
    toast(err.message || '重载失败')
  }
}

/* ── 插件动作：列表点开、详情页「更多」共用一套 ──
   技能早就能更新和卸载，插件原来只有启停与重载 —— 装错了在手机端卸不掉，只能上桌面端。 */
function pluginUpdateBody(item) {
  const source = String(item?.install?.source || '')
  const ref = String(item?.install?.sourceRef || '').trim()
  // 只有能重拉的来源才给「更新」：GitHub 拿仓库、npm 拿包名、货架拿自己的 id
  if (source === 'github' && ref) return { source: 'github', repo: ref }
  if (source === 'npm' && ref) return { source: 'npm', packageName: ref }
  if (source === 'catalog') return { source: 'catalog', pluginId: item.id }
  return null
}

async function pluginUpdate(item) {
  const body = pluginUpdateBody(item)
  if (!body) return
  try {
    const data = await api('/api/my/plugins/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, overwrite: true }),
    })
    const next = data?.plugin
    toast(next?.version ? `已更新到 v${next.version}` : '已更新')
    await loadPlugins()
    const fresh = S.plugins.find((p) => p.id === item.id)
    if (fresh && PLUGIN_VIEW.item?.id === fresh.id) {
      PLUGIN_VIEW.item = fresh
      renderPlugin()
    }
    renderPlugins()
  } catch (err) {
    toast(err.message || '没更新成')
  }
}

async function pluginUninstall(item) {
  try {
    await api(`/api/my/plugins/${encodeURIComponent(item.id)}/uninstall`, { method: 'POST' })
    toast('已卸载')
    await loadPlugins()
    // 正在看它的详情页：这一页已经没内容了，退回列表
    if (PLUGIN_VIEW.item?.id === item.id) {
      PLUGIN_VIEW.item = null
      await openPlugins()
      return
    }
    renderPlugins()
  } catch (err) {
    toast(err.message || '没卸成')
  }
}

function openPluginActions(item) {
  if (!item) return
  const actions = []
  // 清单不合法时启停没有意义，服务端也会拒；这里干脆不摆这颗按钮
  if (item.valid) {
    actions.push({
      label: item.enabled ? '停用' : '启用',
      desc: item.description || '',
      onClick: () => void pluginToggle(item, !item.enabled),
    })
  } else {
    actions.push({ label: '清单不合法', desc: item.error || '', onClick: () => {} })
  }
  // 工具挂了「不可用」通常是宿主没重建：按当前启停值再提交一次，服务端会重载宿主并清掉工具缓存
  if (item.valid && item.enabled) actions.push({ label: '重新加载', onClick: () => void pluginReload(item) })
  if (pluginUpdateBody(item)) {
    actions.push({
      label: '更新',
      desc: String(item.install?.sourceRef || item.id),
      onClick: () => void pluginUpdate(item),
    })
  }
  // 只有一个页面时，动作里直接给「打开页面」，省得再进详情点一次
  const pages = pluginPagesOf(item)
  if (pages.length === 1) {
    actions.push({ label: '打开页面', desc: pages[0].title, onClick: () => void openPluginPage(item, pages[0]) })
  }
  if (document.querySelector('[data-screen]:not([hidden])')?.dataset.screen !== 'plugin') {
    actions.push({ label: '查看详情', onClick: () => openPlugin(item) })
  }
  actions.push({ label: '卸载', danger: true, onClick: () => void pluginUninstall(item) })
  actions.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(actions, { head: { icon: ICON_MENU_PLUGIN, title: item.name || item.id } })
}

/* ── 插件详情：说明是插件自己写的，工具与来路都取真字段 ── */
const PLUGIN_VIEW = { item: null }

const PLUGIN_SOURCE_TEXT = {
  upload: '本地上传',
  'browser-dir': '本地上传',
  git: 'GitHub',
  github: 'GitHub',
  http: '链接',
  npm: 'npm',
  archive: '压缩包',
  catalog: '货架',
  'server-path': '服务器目录',
}

function openPlugin(item) {
  PLUGIN_VIEW.item = item
  renderPlugin()
  showScreen('plugin')
  $('plugin-scroll').scrollTop = 0
}

function renderPlugin() {
  const item = PLUGIN_VIEW.item
  if (!item) return
  const tools = Array.isArray(item.tools) ? item.tools : []
  const caps = Array.isArray(item.capabilities) ? item.capabilities : []
  const state = pluginState(item)
  $('plugin-title').textContent = item.name || item.id
  $('plugin-sub').textContent = [`v${item.version || '—'}`, tools.length ? `${tools.length} 个工具` : '', state.text].filter(Boolean).join(' · ')

  const desc = String(item.description || '').trim()
  $('plugin-desc').textContent = desc
  $('plugin-desc').hidden = !desc

  renderPluginConfig(item)
  renderPluginPages(item)
  renderPluginHost(item)

  // 工具：一条一行，名字下面接插件自己写的说明；当前不可用的挂一块牌
  const box = $('plugin-tools')
  box.innerHTML = ''
  $('plugin-tools-title').hidden = tools.length === 0
  for (const tool of tools) {
    const row = document.createElement('div')
    row.className = 'tool-row'
    const head = document.createElement('div')
    head.className = 'tool-head'
    const name = document.createElement('span')
    name.className = 'tool-name'
    name.textContent = tool.name || tool.id || ''
    head.append(name)
    if (tool.available === false) {
      const tag = document.createElement('span')
      tag.className = 'arch-tag is-idle'
      tag.textContent = '不可用'
      head.append(tag)
    }
    row.append(head)
    if (tool.description) {
      const d = document.createElement('div')
      d.className = 'tool-desc'
      d.textContent = tool.description
      row.append(d)
    }
    box.append(row)
  }

  const rows = []
  if (item.author) rows.push(['作者', item.author])
  if (caps.length) rows.push(['能力', caps.join('、')])
  const src = PLUGIN_SOURCE_TEXT[item.install?.source] || item.install?.source || ''
  if (src) rows.push(['来源', src])
  const at = skillInstallDate(item.install?.installedAt)
  if (at) rows.push(['装于', at])
  if (!item.valid && item.error) rows.push(['问题', item.error])

  const info = $('plugin-info')
  info.innerHTML = ''
  for (const [k, v] of rows) {
    const line = document.createElement('div')
    line.className = 'kv-row'
    const kk = document.createElement('span')
    kk.className = 'kv-k'
    kk.textContent = k
    const vv = document.createElement('span')
    vv.className = 'kv-v'
    vv.textContent = v
    line.append(kk, vv)
    info.append(line)
  }
  info.hidden = rows.length === 0

  const btn = $('plugin-toggle')
  btn.hidden = !item.valid
  btn.textContent = item.enabled ? '停用' : '启用'
}

/* ── 宿主：DSH 插件要宿主跑起来，页面通道和工具才通 ──
   工具忽然整排「不可用」，多半是宿主没起来；桌面端把这块放在设置页，手机端就在详情里给一行状态 + 刷新。 */
function renderPluginHost(item) {
  const box = $('plugin-host')
  const title = $('plugin-host-title')
  if (!box || !title) return
  box.innerHTML = ''
  // 静态页插件不需要宿主，清单不合法的插件也谈不上宿主
  const needs = item.format === 'dsh' && item.valid
  title.hidden = !needs
  if (!needs) return

  const host = item.host || null
  const rows = []
  const loaded = Boolean(host?.loaded)
  rows.push(['状态', loaded ? '运行中' : '未运行'])
  const routes = Array.isArray(host?.routes) ? host.routes : []
  if (loaded) rows.push(['通道', routes.length ? String(routes.length) + ' 个' : '无'])
  if (host?.error) rows.push(['错误', String(host.error)])

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  for (const [k, v] of rows) {
    const row = document.createElement('div')
    row.className = 'row'
    row.dataset.k = k
    const label = document.createElement('span')
    label.className = 'row-label'
    label.textContent = k
    const value = document.createElement('span')
    value.className = 'row-value'
    value.textContent = v
    row.append(label, value)
    wrap.append(row)
  }

  const act = document.createElement('button')
  act.type = 'button'
  act.className = 'row'
  act.id = 'plugin-host-refresh'
  act.dataset.k = '刷新宿主'
  const label = document.createElement('span')
  label.className = 'row-label'
  label.textContent = '刷新宿主'
  act.append(label)
  act.addEventListener('click', () => void refreshPluginHost())
  wrap.append(act)

  box.append(wrap)
}

async function refreshPluginHost() {
  const item = PLUGIN_VIEW.item
  if (!item || HOST_BUSY) return
  HOST_BUSY = true
  try {
    const data = await api(`/api/my/plugins/${encodeURIComponent(item.id)}/host`)
    item.host = data?.status || item.host
    renderPluginHost(item)
    toast(item.host?.loaded ? '宿主在运行' : '宿主没起来')
  } catch (err) {
    toast(err.message || '没读到宿主状态')
  } finally {
    HOST_BUSY = false
  }
}

let HOST_BUSY = false

/* ── 插件页面：手机端拿一张票据，顶层打开服务端的内核页 ──
   插件页面代码在服务器上，而 App 的 WebView 源是 https://localhost，两边不同源：
   iframe 里的脚本带不上 Bearer，跨站 iframe 也种不下 SameSite=Lax 的会话 cookie。
   所以这里不嵌 iframe，而是先用 Bearer 换一张 10 分钟票据，再把整个 WebView 顶层
   导航到 /plugin-page/go —— 顶层那一跳能把员工会话种进服务器域，之后内核页、
   /plugins/assets/*、rpc / gateway 全按桌面端同一条链路走，功能不缺一块。 */
const PLUGIN_PAGE = { item: null, page: null, url: '', busy: false, tries: 0, view: '' }

function pluginPagesOf(item) {
  const pages = Array.isArray(item?.pages) ? item.pages : []
  return pages
    .map((page, index) => ({
      id: String(page?.id || page?.file || page?.path || `p${index + 1}`),
      title: String(page?.title || page?.file || page?.path || `页面 ${index + 1}`),
      file: String(page?.file || page?.path || page?.id || ''),
      kind: page?.kind === 'dsh-client' ? 'dsh-client' : 'html',
    }))
    .filter((page) => page.file)
}

function renderPluginPages(item) {
  const pages = pluginPagesOf(item)
  const title = $('plugin-pages-title')
  const box = $('plugin-pages')
  if (!box) return
  box.innerHTML = ''
  if (title) title.hidden = pages.length === 0
  if (!pages.length) return
  const wrap = document.createElement('div')
  wrap.className = 'rows'
  for (const page of pages) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'row'
    row.dataset.page = page.file
    const label = document.createElement('span')
    label.className = 'row-label'
    label.textContent = page.title
    const chev = document.createElement('span')
    chev.className = 'row-chev'
    chev.textContent = '›'
    row.append(label, chev)
    row.addEventListener('click', () => void openPluginPage(item, page))
    wrap.append(row)
  }
  box.append(wrap)
}

/** 这张票值不值得再要一次：网络断了、网关 5xx、限流都值得；401/403/404 再试也是同一句话 */
function pluginPageRetryable(err) {
  const status = Number(err?.status || 0)
  if (err?.code === 'EAB_INSECURE') return false
  if (!status) return true
  if (status === 401 || status === 403 || status === 404) return false
  return status >= 500 || status === 408 || status === 429
}

/* 配置只存在于内核页的「设置」页签里（插件自己注册 settings.section 才画得出内容），
   所以这里不做第二套表单，只把票换成带 view=settings 的那一张，落到内核的设置页签。 */
function renderPluginConfig(item) {
  const box = $('plugin-config')
  if (!box) return
  box.innerHTML = ''
  const pages = pluginPagesOf(item)
  // 静态页插件没有内核页，也就没有设置页签
  if (item?.format !== 'dsh' || !item.valid || pages.length === 0) return
  const wrap = document.createElement('div')
  wrap.className = 'rows'
  const row = document.createElement('button')
  row.type = 'button'
  row.className = 'row'
  row.id = 'plugin-config-row'
  const label = document.createElement('span')
  label.className = 'row-label'
  label.textContent = '插件配置'
  const chev = document.createElement('span')
  chev.className = 'row-chev'
  chev.textContent = '›'
  row.append(label, chev)
  row.addEventListener('click', () => void openPluginPage(item, pages[0], { view: 'settings' }))
  wrap.append(row)
  box.append(wrap)
}

/** App 当前主题：插件页在 WebView 里跟着走，不然深色 App 会跳出一张白页 */
function currentThemeName() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

async function openPluginPage(item, page, options = {}) {
  if (!item || PLUGIN_PAGE.busy) return
  const view = options?.view === 'settings' ? 'settings' : ''
  PLUGIN_PAGE.busy = true
  PLUGIN_PAGE.item = item
  PLUGIN_PAGE.page = page
  PLUGIN_PAGE.url = ''
  PLUGIN_PAGE.tries = 0
  PLUGIN_PAGE.view = view
  $('pp-title').textContent = view === 'settings' ? '插件配置' : (page?.title || item.name || '插件页面')
  // 页头已经写着插件名时，副行不再重复一遍，只说这是内核页
  $('pp-sub').textContent = view === 'settings'
    ? (item.name || '')
    : [page?.title && page.title !== item.name ? item.name : '', page?.kind === 'dsh-client' ? '内核页' : ''].filter(Boolean).join(' · ')
  $('pp-error').hidden = true
  $('pp-loading').hidden = false
  showScreen('plugin-page')
  try {
    // 票据接口偶发 502 / 超时：换一次票就通了，没必要让人手点重试
    for (let attempt = 0; attempt < 2; attempt += 1) {
      PLUGIN_PAGE.tries = attempt + 1
      try {
        const data = await api(`/api/my/plugins/${encodeURIComponent(item.id)}/page-ticket`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entry: page?.file || '', title: page?.title || '', ...(view ? { view } : {}), theme: currentThemeName() }),
        })
        const url = String(data?.url || '').trim()
        if (!url) throw new Error('服务端没给出页面地址')
        PLUGIN_PAGE.url = url
        gotoPluginUrl(url)
        return
      } catch (err) {
        if (attempt === 0 && pluginPageRetryable(err)) {
          await new Promise((resolve) => setTimeout(resolve, 600))
          continue
        }
        throw err
      }
    }
  } catch (err) {
    $('pp-loading').hidden = true
    $('pp-error').hidden = false
    $('pp-error-t').textContent = err?.message || '打不开插件页面'
  } finally {
    PLUGIN_PAGE.busy = false
  }
}

/** 整页跳到服务端兑换入口；票只有一次机会，失败就回详情页重试 */
function gotoPluginUrl(url) {
  const full = /^https?:/i.test(url) ? url : API_BASE + url
  location.assign(full)
}

function closePluginPage() {
  PLUGIN_PAGE.url = ''
  PLUGIN_PAGE.view = ''
  if (PLUGIN_PAGE.item) openPlugin(PLUGIN_PAGE.item)
  else showScreen('plugins')
}

/* ── 安装插件：货架 / GitHub / npm 三个来源，落地统一走 /api/my/plugins/install ── */
const PLUGIN_ADD = { source: 'catalog', busy: false }

function pluginAddSourceText(source) {
  return source === 'github' ? 'GitHub 仓库' : source === 'npm' ? 'npm 包' : source === 'archive' ? '压缩包' : '货架'
}

function setPluginAddSource(source) {
  PLUGIN_ADD.source = source
  const tabs = $('pa-src')
  if (tabs) tabs.querySelectorAll('button[data-src]').forEach((b) => b.classList.toggle('is-on', b.dataset.src === source))
  document.querySelectorAll('#screen-plugin-add [data-for]').forEach((row) => {
    row.hidden = row.dataset.for !== source
  })
}

function openPluginAdd() {
  PLUGIN_ADD.busy = false
  PLUGIN_ADD.source = 'catalog'
  for (const id of ['pa-catalog', 'pa-repo', 'pa-npm', 'pa-npm-ver', 'pa-archive-url']) {
    const el = $(id)
    if (el) el.value = ''
  }
  const err = $('pa-err')
  if (err) {
    err.hidden = true
    err.textContent = ''
  }
  setPluginAddSource('catalog')
  showScreen('plugin-add')
}

function pluginAddError(text) {
  const err = $('pa-err')
  if (!err) return
  err.textContent = text
  err.hidden = !text
}

async function submitPluginAdd() {
  if (PLUGIN_ADD.busy) return
  const source = PLUGIN_ADD.source
  const body = { source }
  if (source === 'catalog') {
    const id = String($('pa-catalog')?.value || '').trim()
    if (!id) return pluginAddError('请填插件 ID')
    body.pluginId = id
  } else if (source === 'github') {
    const repo = String($('pa-repo')?.value || '').trim()
    if (!repo.includes('/')) return pluginAddError('仓库要写成 owner/repo')
    body.repo = repo
  } else if (source === 'archive') {
    const url = String($('pa-archive-url')?.value || '').trim()
    if (!url) return pluginAddError('请填压缩包链接（.tgz / .tar.gz）')
    body.url = url
  } else {
    const name = String($('pa-npm')?.value || '').trim()
    if (!name) return pluginAddError('请填 npm 包名')
    body.packageName = name
    body.version = String($('pa-npm-ver')?.value || '').trim()
  }
  pluginAddError('')
  PLUGIN_ADD.busy = true
  const btn = $('pa-submit')
  if (btn) {
    btn.disabled = true
    btn.textContent = '安装中'
  }
  try {
    const data = await api('/api/my/plugins/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const name = data?.plugin?.name || data?.plugin?.id || '插件'
    toast(data?.replaced ? `${name} 已更新` : `${name} 已安装`)
    S.plugins = []
    S.plugTab = 'plugins'
    await openPlugins()
  } catch (err) {
    pluginAddError(err?.message || '安装失败')
  } finally {
    PLUGIN_ADD.busy = false
    if (btn) {
      btn.disabled = false
      btn.textContent = '安装'
    }
  }
}

/** 技能与插件同一套规矩：本人装的、能启停、清单不合法不给动 */
function skillState(skill) {
  if (!skill?.valid) return { text: '异常', tone: 'is-bad' }
  if (!skill?.enabled) return { text: '已停用', tone: 'is-idle' }
  return { text: '', tone: '' }
}

async function loadSkills() {
  try {
    const data = await api('/api/my/skills')
    S.skills = Array.isArray(data?.skills) ? data.skills : []
  } catch {
    S.skills = []
  }
  return S.skills
}

function renderSkills() {
  const box = $('skills-list')
  box.innerHTML = ''
  const items = S.skills
  $('skills-empty').hidden = items.length > 0
  if (!items.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = item.id

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'arch-title'
    t.textContent = item.name || item.id
    const m = document.createElement('span')
    m.className = 'arch-meta'
    const tools = Array.isArray(item.tools) ? item.tools.length : 0
    m.textContent = [`v${item.version || '—'}`, tools ? `${tools} 个工具` : ''].filter(Boolean).join(' · ')
    main.append(t, m)
    main.addEventListener('click', () => {
      const triggers = (item.triggers || []).filter(Boolean)
      const desc = triggers.length
        ? `触发：${triggers.join('、')}`
        : String(item.instructionPreview || '').split('\n').filter(Boolean).slice(0, 1).join('')
      const actions = []
      if (item.valid) {
        actions.push({
          label: item.enabled ? '停用' : '启用',
          desc: desc || '',
          onClick: () => void skillToggle(item, !item.enabled),
        })
      } else {
        actions.push({ label: '清单不合法', desc: item.error || '', onClick: () => {} })
      }
      actions.push({ label: '查看说明', onClick: () => openSkill(item) })
      // 从仓库或链接装的才有「更新」：别的来源重拉不到东西
      const ref = item.install?.sourceRef || ''
      const kind = item.install?.source === 'git' ? 'github' : item.install?.source === 'http' ? 'url' : ''
      if (kind && ref) actions.push({ label: '更新', desc: ref, onClick: () => void skillUpdate(item, kind, ref) })
      actions.push({ label: '卸载', danger: true, onClick: () => void skillUninstall(item) })
      actions.push({ label: '取消', cancel: true, onClick: () => {} })
      openSheet(actions, { head: { icon: ICON_MENU_PLUGIN, title: item.name || item.id } })
    })

    row.append(main)
    const state = skillState(item)
    if (state.text) {
      const tag = document.createElement('span')
      tag.className = 'arch-tag'
      tag.textContent = state.text
      row.append(tag)
    }
    wrap.append(row)
  }
}

async function skillToggle(item, enabled) {
  try {
    await api(`/api/my/skills/${encodeURIComponent(item.id)}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
    toast(enabled ? '已启用' : '已停用')
    await loadSkills()
    const fresh = S.skills.find((s) => s.id === item.id)
    if (fresh && SKILL_VIEW.item?.id === fresh.id) {
      SKILL_VIEW.item = fresh
      renderSkill()
    }
    renderSkills()
  } catch (err) {
    toast(err.message || '没切成')
  }
}

/** 更新：拿原来那条来源重拉一次并覆盖，服务端会重新扫描与校验 */
async function skillUpdate(item, kind, ref) {
  try {
    const body = { source: kind, overwrite: true }
    if (kind === 'github') body.repo = ref
    else body.url = ref
    await api('/api/my/skills/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    toast('已更新')
    await loadSkills()
    const fresh = S.skills.find((s) => s.id === item.id)
    if (fresh && SKILL_VIEW.item?.id === fresh.id) {
      SKILL_VIEW.item = fresh
      renderSkill()
    }
    renderSkills()
  } catch (err) {
    toast(err.message || '没更新成')
  }
}

/** 卸载：这个包从本人目录里彻底拿掉，是不可恢复的动作 */
async function skillUninstall(item) {
  try {
    await api(`/api/my/skills/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    toast('已卸载')
    await loadSkills()
    // 正在看它的详情页：这一页已经没有内容，退回列表
    if (SKILL_VIEW.item?.id === item.id) {
      SKILL_VIEW.item = null
      await openPlugins()
      return
    }
    renderSkills()
  } catch (err) {
    toast(err.message || '没卸成')
  }
}

/* ── 技能详情：说明原文照正文排版渲染，下面几行是它自己的真实字段 ── */
const SKILL_VIEW = { item: null, overwrite: false }

const RISK_TEXT = { low: '低风险', medium: '中风险', high: '高风险' }
const SKILL_LEVEL_TEXT = { L0: 'L0 纯提示词', L1: 'L1 只读工具', L2: 'L2 写入工具', L3: 'L3 页面 / 后台' }

function openSkill(item) {
  SKILL_VIEW.item = item
  renderSkill()
  showScreen('skill')
  $('skill-scroll').scrollTop = 0
}

function skillInstallDate(iso) {
  const d = new Date(iso || '')
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

function renderSkill() {
  const item = SKILL_VIEW.item
  if (!item) return
  const tools = Array.isArray(item.tools) ? item.tools : []
  const triggers = (item.triggers || []).filter(Boolean)
  $('skill-title').textContent = item.name || item.id
  $('skill-sub').textContent = [`v${item.version || '—'}`, tools.length ? `${tools.length} 个工具` : '', item.valid && !item.enabled ? '已停用' : '']
    .filter(Boolean)
    .join(' · ')

  // 说明原文：首行是「# 技能名」时去掉——标题已经在页头上了，不重复一遍
  const body = String(item.instructionPreview || '').replace(/^#\s+[^\n]*\n+/, '').trim()
  const doc = $('skill-doc')
  doc.innerHTML = body ? formatText(body) : ''
  doc.hidden = !body

  const rows = []
  if (triggers.length) rows.push(['触发', triggers.join('、')])
  if (tools.length) rows.push(['工具', tools.join('、')])
  const scopes = (item.scopes || []).filter(Boolean)
  if (scopes.length) rows.push(['权限', scopes.join('、')])
  if (item.level) rows.push(['等级', SKILL_LEVEL_TEXT[item.level] || item.level])
  const src = item.install?.sourceRef || item.install?.source || ''
  if (src) rows.push(['来源', src])
  const sum = String(item.checksum || '').replace(/^sha256:/i, '')
  if (sum) rows.push(['校验和', sum.slice(0, 12)])
  const at = skillInstallDate(item.install?.installedAt)
  if (at) rows.push(['装于', at])
  if (RISK_TEXT[item.risk] && item.risk !== 'low') rows.push(['风险', RISK_TEXT[item.risk]])
  if (!item.valid && item.error) rows.push(['问题', item.error])

  const info = $('skill-info')
  info.innerHTML = ''
  for (const [k, v] of rows) {
    const line = document.createElement('div')
    line.className = 'kv-row'
    const kk = document.createElement('span')
    kk.className = 'kv-k'
    kk.textContent = k
    const vv = document.createElement('span')
    vv.className = 'kv-v'
    vv.textContent = v
    line.append(kk, vv)
    info.append(line)
  }
  info.hidden = rows.length === 0

  const btn = $('skill-toggle')
  btn.hidden = !item.valid
  btn.textContent = item.enabled ? '停用' : '启用'
}

/* ── 安装技能：仓库或压缩包链接，先扫一遍给我看风险，确认了才落地 ── */
const SKILL_PREVIEW = { body: null, data: null }

function openSkillAdd() {
  $('sk-repo').value = ''
  $('sk-url').value = ''
  $('sk-npm').value = ''
  $('sk-err').hidden = true
  $('sk-submit').textContent = '下一步'
  showScreen('skill-add')
  requestAnimationFrame(() => $('sk-repo').focus({ preventScroll: true }))
}

async function submitSkillAdd() {
  const repo = $('sk-repo').value.trim()
  const url = $('sk-url').value.trim()
  const npm = $('sk-npm').value.trim()
  const err = $('sk-err')
  const showErr = (msg) => { err.textContent = msg; err.hidden = false }
  if (!repo && !url && !npm) {
    showErr('填仓库、链接或 npm 包')
    return
  }
  const body = repo
    ? { source: 'github', repo }
    : npm
      ? { source: 'npm', package: npm }
      : { source: 'url', url }
  const btn = $('sk-submit')
  btn.disabled = true
  try {
    // 先要一份扫描结果：拉下来、扫完就删，服务端不写 skills/
    SKILL_PREVIEW.data = await api('/api/my/skills/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    SKILL_PREVIEW.body = body
    renderSkillPreview()
    showScreen('skill-preview')
  } catch (e) {
    showErr(e.message || '扫不了')
  } finally {
    btn.disabled = false
  }
}

function renderSkillPreview() {
  const data = SKILL_PREVIEW.data || {}
  const p = data.preview || {}
  $('skp-title').textContent = p.name || p.skillId || '安装技能'
  $('skp-sub').textContent = [p.version ? `v${p.version}` : '', p.level || ''].filter(Boolean).join(' · ')

  const rows = [['风险', RISK_TEXT[p.risk] || p.risk || '—']]
  // 每条命中都单独一行，key 用扫描器给的分类：藏一条就等于替用户拍了板
  for (const f of Array.isArray(p.findings) ? p.findings : []) {
    rows.push([f.category || RISK_TEXT[f.severity] || '命中', f.message || f.code || ''])
  }
  if (p.alreadyInstalled) rows.push(['已有', '同名技能，确认后覆盖'])
  if (Number(data.fileCount)) rows.push(['文件', `${data.fileCount} 个`])

  const box = $('skp-info')
  box.innerHTML = ''
  for (const [k, v] of rows) {
    const line = document.createElement('div')
    line.className = 'kv-row'
    const kk = document.createElement('span')
    kk.className = 'kv-k'
    kk.textContent = k
    const vv = document.createElement('span')
    vv.className = 'kv-v'
    vv.textContent = v
    line.append(kk, vv)
    box.append(line)
  }
  $('skp-confirm').textContent = p.alreadyInstalled ? '覆盖安装' : '确认安装'
}

async function confirmSkillInstall() {
  if (!SKILL_PREVIEW.body) return
  const body = { ...SKILL_PREVIEW.body }
  if (SKILL_PREVIEW.data?.preview?.alreadyInstalled) body.overwrite = true
  const btn = $('skp-confirm')
  btn.disabled = true
  try {
    await api('/api/my/skills/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    toast('已安装')
    SKILL_PREVIEW.body = null
    SKILL_PREVIEW.data = null
    S.skills = []
    S.plugTab = 'skills'
    await openPlugins()
  } catch (e) {
    // 扫描拦下来的包就停在这一页，把服务端那句话放回去
    toast(e.message || '没装上')
  } finally {
    btn.disabled = false
  }
}

/** 两个页签共用一个页头：切页签就换数据、换副标题，不跳页 */
function plugTabsBind() {
  $('plugins-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]')
    if (!b) return
    S.plugTab = b.dataset.tab
    void openPlugins()
  })
}

/** 连接器内部市场/已安装双 Tab：市场查外部、已安装看公司已接入的 */
function connTabsBind() {
  const tabs = $('conn-tabs')
  if (!tabs) return
  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-conn-tab]')
    if (!b) return
    S.connTab = b.dataset.connTab
    tabs.querySelectorAll('button[data-conn-tab]').forEach((x) => x.classList.toggle('is-on', x === b))
    syncConnPanes()
    if (S.connTab === 'installed') {
      renderConnectors()
      return
    }
    if (S.connMarket.length) {
      renderConnectorMarket()
      return
    }
    $('connectors-market-list').innerHTML = skeletonSessions(3)
    void loadConnMarket()
  })
}

/** §269 页头放大镜 → 独立搜索页；三个页签共用这一页，只换标题和查询类别 */
function plugSearchBind() {
  const head = $('btn-search-any')
  if (head) head.addEventListener('click', () => openPlugSearch())
  const back = $('btn-plugsearch-back')
  if (back) back.addEventListener('click', () => closePlugSearch())
  const input = $('plugsearch-input')
  if (!input) return
  input.addEventListener('input', (e) => {
    SEARCH.q = String(e.target.value || '')
    const kind = SEARCH.kind
    // 插件 / 技能不给词就直接清空，免得空词把整库拉回来
    if (!SEARCH.q.trim() && kind !== 'connector') {
      S.market[kind] = []
      renderSearchResults()
      return
    }
    clearTimeout(marketTimer)
    marketTimer = setTimeout(() => void searchMarket(kind, SEARCH.q), 280)
  })
}

function clearMarket(kind) {
  S.market[kind] = []
  S.marketMeta[kind] = null
  if (SEARCH.on && SEARCH.kind === kind) renderSearchResults()
}

async function copyTextWith(text, okText) {
  toast((await copyShareText(text)) ? okText : '复制不了，长按选中试试')
}

async function pinSession(s, pinned) {
  // §200：置顶先落屏（顺序立刻对），动作进队列
  s.pinnedAt = pinned ? new Date().toISOString() : null
  reorderPinned()
  renderSessions()
  await outboxAdd('pin', s.id, { pinned })
  toast(pinned ? '已置顶' : '已取消置顶')
  void outboxFlush()
}

/* 从菜单进「多选」：挪到全部对话再把人放回选中态，批量置顶/删除仍然只有那一处 */
function pickFrom(id) {
  if ($('screen-list')?.hidden !== false) openSessionList()
  requestAnimationFrame(() => { if (!SEL.on) enterPick(id); else togglePick(id) })
}

function askDeleteSession(s) {
  openSheet([
    { label: '删除这个对话', danger: true, onClick: () => void deleteOneSession(s) },
    { label: '取消', cancel: true, onClick: () => {} },
  ], { head: { icon: sessionGlyph(isWorkSession(s)), title: s.title || '未命名对话', work: isWorkSession(s) } })
}

async function deleteOneSession(s) {
  // §200：本地先删（列表立刻少一行），动作进队列；推不上去也不会把它摆回来
  const sid = s.id
  dropSessionLocal(sid)
  if (S.sessionId === sid) S.sessionId = null
  await outboxAdd('del', sid, {})
  // 删的正是当前这条：对话页退回最近一条，一条不剩就开新会话
  if (S.view === 'chat' && !S.sessionId) {
    const next = S.sessions[0]
    if (next) openChat(next.id, next.title)
    else openChat(null)
  }
  toast(navigator.onLine === false ? '已删除，联网后同步' : '已删除')
  void outboxFlush()
}

/* 会话行首的类型图标：气泡 = 对话，方框笔 = 工作任务。
   两类混在同一个「最近」列表里，只能靠这枚图标分辨，不再单独开任务页。 */
const ICON_SESSION_CHAT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.6a7.4 7.4 0 0 1-10.8 6.6L5 19.4l1.3-3.7A7.4 7.4 0 1 1 20 11.6z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
const ICON_SESSION_WORK = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.8" y="2.8" width="10.4" height="10.4" rx="2.1" fill="none" stroke="currentColor" stroke-width="1.35"/><path d="m5.8 10.6.4-2 4.7-4.7a1 1 0 0 1 1.4 0l.5.5a1 1 0 0 1 0 1.4L8 10.2l-2.2.4Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>'

/** 一条会话算不算「工作任务」：挂了 workTask 或正在跑回合；老数据里 projectMode=task 也算 */
function isWorkSession(s) {
  if (!s) return false
  return Boolean(s.workTask) || s.projectMode === 'task' || S.liveIds.has(s.id)
}
function sessionGlyph(isWork) {
  return isWork ? ICON_SESSION_WORK : ICON_SESSION_CHAT
}

/** 这条会话此刻是不是「在回复」：只认正在跑的回合与排队，跑完的状态不转圈 */
function sessionLive(s) {
  if (!s || !s.id) return false
  if (S.liveIds.has(s.id)) return true
  const st = s.workTask?.status || ''
  return st === 'running' || st === 'queued'
}

const ICON_SESSION_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.4 3.6h5.2l-.9 4.6 3.7 3.7v1.9h-4.4v6.6L12 22l-1-1.6v-6.6H6.6v-1.9l3.7-3.7-.9-4.6z" fill="currentColor"/></svg>'

/* 置顶时间可能是 ISO 串也可能是毫秒数（列表接口和详情接口不一样），统一成毫秒比较 */
function pinMs(v) {
  if (!v) return 0
  return typeof v === 'number' ? v : (Date.parse(v) || 0)
}

/* 会话副行的任务状态文案：独立于任务页的 pill 文案，这里要能单独成句（"已完成"而不是"完成"） */
const SESSION_STATUS = {
  running: '进行中',
  interrupted: '已中断',
  waiting_approval: '待确认',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
}

function renderSessions() {
  const list = $('session-list')
  list.innerHTML = ''
  // §242：会话页只负责把会话铺出来（搜索历史、结果在另一块里画），
  // 列表页自己不再留一份就地过滤 —— 两处都能搜，用户不知道该在哪个框里打字。
  const items = S.sessions.slice()
  const empty = items.length === 0
  $('list-empty').hidden = !empty
  $('list-empty-t').textContent = '还没有对话'
  $('list-empty-s').textContent = '问点什么，或者让它帮你跑一个任务'
  $('list-empty-s').hidden = false
  $('btn-new-empty').hidden = false
  // 一屏一个列表，不再切"今天/昨天/更早"：段头把连续的视线打断，找东西反而慢。
  // 置顶的恒在最上（置顶时间倒序），其余按最后活动时间倒序。
  const ordered = items.slice().sort((a, b) => {
    const pa = pinMs(a.pinnedAt)
    const pb = pinMs(b.pinnedAt)
    if (pa || pb) return pb - pa
    return (b.updatedAt || 0) - (a.updatedAt || 0)
  })

  for (const s of ordered) {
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
    // 副行只放"标题里看不出来的信息"：任务状态。类型已经由行首图标交代，这里不再重复"任务"两个字
    // 待确认不写副行：它得在标题右侧当徽标，一眼看得见，而不是沉在灰字里
    const taskStatus = s.workTask?.status || ''
    const st = taskStatus === 'waiting_approval' ? 'waiting_approval' : (S.liveIds.has(s.id) ? 'running' : taskStatus)
    const needsMe = st === 'waiting_approval'
    if (!needsMe && SESSION_STATUS[st]) {
      sub.textContent = SESSION_STATUS[st]
    } else sub.hidden = true

    // 时间单独靠右：标题占一行读起来才像会话列表，而不是文档目录
    const when = document.createElement('span')
    when.className = 'session-time'
    when.textContent = relTime(s.updatedAt) || ''

    main.append(title, sub)
    // 多选里点一下是勾选，不是进会话；长按进多选，跟消息、音色那两处同一套手感
    btn.addEventListener('click', () => {
      if (SEL.on) { togglePick(s.id, btn); return }
      openChat(s.id, s.title)
    })
    bindLongPress(btn, () => { if (!SEL.on) sessionMenu(s) })
    if (SEL.on) {
      const pick = document.createElement('span')
      pick.className = 'pick-dot' + (SEL.ids.has(s.id) ? ' is-on' : '')
      pick.setAttribute('aria-hidden', 'true')
      pick.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      btn.append(pick)
      btn.classList.toggle('is-sel', SEL.ids.has(s.id))
    }

    // 通过「这个对话有没有工作任务」判类型；跑着任务的也算工作对话
    const isWork = isWorkSession(s)
    const ico = document.createElement('span')
    ico.className = 'session-ico' + (isWork ? ' is-work' : '')
    ico.setAttribute('aria-hidden', 'true')
    ico.innerHTML = isWork ? ICON_SESSION_WORK : ICON_SESSION_CHAT

    // 进行中不再单独挂 pill：状态已经写在副行，右侧只留时间，一行才干净
    // 图标和正文包一层：这样图标对齐的是标题第一行的顶边，而不是整行的垂直中线
    const lead = document.createElement('span')
    lead.className = 'session-lead'
    lead.append(ico, main)
    // 置顶标记放在时间左侧：不抢标题的宽度，也不会在图块角上糊成一团
    const right = []
    if (pinMs(s.pinnedAt)) {
      const pin = document.createElement('span')
      pin.className = 'session-pin'
      pin.setAttribute('aria-hidden', 'true')
      pin.innerHTML = ICON_SESSION_PIN
      right.push(pin)
    }
    // 待确认顶掉时间：这一行此刻最该说的是"要你一句话"，而不是几小时前更新过
    if (needsMe) {
      const badge = document.createElement('span')
      badge.className = 'session-badge'
      badge.textContent = '待确认'
      right.push(badge)
    }
    if (s.id !== S.sessionId && !S.liveIds.has(s.id) && hasLocalUnread(s) && !needsMe) {
      const dot = document.createElement('span')
      dot.className = 'dot'
      right.push(dot)
    }
    when.hidden = needsMe
    btn.append(lead, ...right, when)
    li.append(btn)
    list.append(li)
  }

  updateChatEmpty()
  // 列表刷新往往意味着任务状态变了：顺手把对话页那行状态对一遍
  syncChatState()
  drawerApi.refresh?.()
}

/* ══════════════════════════════ 空态与引导 */

/* 空态四张卡：图标用同一套线性描边，别混 emoji 与实心图 */
const ICO_REPORT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.8h8.4L19 8.4v11.8H6z"/><path d="M14 3.8v4.8h4.6M9 13h6M9 16.4h4.4"/></svg>'
const ICO_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.2"/><path d="M15.6 15.6L20 20"/></svg>'
const ICO_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.8 7.4h6l1.8 2.4h8.6v9.4H3.8z"/><path d="M3.8 7.4V5.6h5l1.6 1.8"/></svg>'
const ICO_PLAY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.8" y="3.8" width="16.4" height="16.4" rx="4"/><path d="M10.2 8.8l5 3.2-5 3.2z"/></svg>'

const CHIPS = [
  { label: '写周报', icon: ICO_REPORT, text: '帮我整理这周的工作，写成一份周报' },
  { label: '查资料', icon: ICO_SEARCH, text: '帮我查一下最近的行业动态，给要点' },
  { label: '整理文件', icon: ICO_FOLDER, text: '把我给的文件整理成一份清单' },
  { label: '跑任务', icon: ICO_PLAY, text: '帮我跑一个任务，先告诉我你能做什么' },
]

/** 问好按钟点换一句，带上用户自己的名字；没人名就只留问好 */
function greetText() {
  const h = new Date().getHours()
  const part = h < 5 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好'
  const name = String((getPerson() || {}).name || (getPerson() || {}).nickname || '').trim()
  return name ? `${part}，${name}` : part
}

function paintGreet() {
  const el = $('chat-greet')
  if (el) el.textContent = greetText()
}

function setupChips() {
  const box = $('chips')
  for (const c of CHIPS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'chip'
    const ico = document.createElement('span')
    ico.className = 'chip-ico'
    ico.innerHTML = c.icon
    const t = document.createElement('span')
    t.className = 'chip-t'
    t.textContent = c.label
    btn.append(ico, t)
    btn.addEventListener('click', () => {
      if (S.streaming) return
      $('input').value = ''
      sendTurn(c.text)
    })
    box.append(btn)
  }
}

/** 空会话才显示问好与引导卡；一旦有内容就让位给消息 */
function updateChatEmpty() {
  const empty = $('chat-empty')
  if (!empty) return
  const blank = $('msgs').children.length === 0
  empty.hidden = !blank
  $('screen-chat').classList.toggle('is-blank', blank)
  $('chips').hidden = !blank
  if (blank) paintGreet()
  // 空会话没有可翻的东西，回到最新那颗键也不该在
  if (blank && $('to-bottom')) $('to-bottom').hidden = true
}

/* ══════════════════════════════ 时序思维链（TCT）
   服务端把一轮里的思考 / 过程说明 / 工具调用按 atMs 排成 timeline，
   历史落在 message.meta.timeline，实时走 SSE 与 runs/active 快照。
   手机上：气泡上方一条折叠条，展开是一条竖线时间轴；正文只留结论。 */

const ICO_LAYERS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 4.5-8 4.5-8-4.5L12 3z"/><path d="M4 12l8 4.5 8-4.5"/><path d="M4 16.5L12 21l8-4.5"/></svg>'
const ICO_CHEV_MINI = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>'

/** 模型偶尔把工具调用写成正文：<tool_call>\n<function=browser>\n\n</tool_call>
    整段塞进气泡就是内部协议泄漏。这里剥掉，并把工具名留下来补进时间线。 */
function cleanAnswer(raw) {
  const text = String(raw == null ? '' : raw)
  if (!/<tool_call[\s>]/i.test(text)) return { text, tools: [] }
  const tools = []
  const re = /<function\s*=\s*([A-Za-z0-9_.\-]+)\s*>/gi
  let m = re.exec(text)
  while (m) { tools.push(m[1]); m = re.exec(text) }
  const visible = text
    .replace(/<tool_call[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<\/?tool_call[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text: visible, tools }
}

/** 工具 id 翻成人话：桌面端给的名字优先，兜底用 id 末段 */
const TOOL_LABELS = {
  'browser': '浏览器',
  'agent.spawn': '并行子 Agent',
  'agent.ask_parent': '向父 Agent 提问',
  'plan.write': '写任务计划',
  'plan.update': '更新计划步骤',
  'capability.run': '本机能力包',
  'tool.search': '搜索工具目录',
  'workspace.write': '写入工作区文件',
  'workspace.read': '读取工作区文件',
  'workspace.search': '搜索工作区文件',
  'office.read_outline': '读取 Office 文档结构',
  'agent.publish_artifact': '登记任务产物',
  'computer': '电脑接管',
  // 服务端工具 id 常落成英文原名（read_file / grep…），手机上换成中文动作
  'read_file': '读文件',
  'write_file': '写文件',
  'list_dir': '看目录',
  'grep': '全仓搜索',
  'glob': '找文件',
  'run_command': '执行命令',
  'terminal': '执行命令',
  'web_search': '联网搜索',
  'fetch_url': '打开网页',
  'open': '打开页面',
  'plugin_sync': '同步插件',
}

/** 摘要为空时的一句说明，避免工具行只剩一个名字 */
const TOOL_HINTS = {
  'browser': '打开网页核对',
  'agent.spawn': '派发子 Agent 并行处理',
  'plan.write': '拆成本轮的步骤',
  'plan.update': '推进步骤状态',
  'capability.run': '调用本机已安装的能力',
  'tool.search': '找合适的工具',
  'workspace.write': '写文件',
  'workspace.read': '读文件',
  'workspace.search': '找文件',
  'office.read_outline': '看文档结构',
  'agent.publish_artifact': '登记产物',
  'computer': '接管鼠标键盘',
}

function toolLabel(item) {
  const id = String(item.toolId || '')
  if (TOOL_LABELS[id]) return TOOL_LABELS[id]
  if (item.name) return item.name
  return id || '工具调用'
}

function toolHint(item) {
  const id = String(item.toolId || '')
  return TOOL_HINTS[id] || ''
}

/** 工具摘要：服务端有时直接把入参 JSON 当 summary，用户看不了这种字符串 */
function cleanSummary(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  if (/^[[{]/.test(s)) return ''
  return s.length > 56 ? `${s.slice(0, 56)}…` : s
}

/** 工具参数 / 返回值的可读文本：能解析的 JSON 摊成多行，其余原样，超长截断 */
const PAYLOAD_MAX = 4000
function payloadText(value) {
  if (value === null || value === undefined) return ''
  let text = ''
  if (typeof value === 'string') {
    text = value.trim()
    if (!text || text === '{}' || text === '[]') return ''
    if (/^[[{]/.test(text)) {
      try {
        return JSON.stringify(JSON.parse(text), null, 2)
      } catch {
        return text
      }
    }
    return text
  }
  try {
    const json = JSON.stringify(value, null, 2)
    return json && json !== '{}' && json !== '[]' ? json : ''
  } catch {
    return String(value)
  }
}

function payloadCut(text) {
  const s = String(text || '')
  return s.length > PAYLOAD_MAX ? `${s.slice(0, PAYLOAD_MAX)}\n…（共 ${s.length} 字，后面省略）` : s
}

/* §276 时间轴不再画「相对本轮开始的时刻」，fmtAt 随之退休 */

function fmtWall(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  const rest = Math.round(s % 60)
  return rest ? `${m} 分 ${rest} 秒` : `${m} 分`
}

/** meta.timeline + meta.toolCalls → 统一条目；工具结果按 id 合并进对应项。
    工具行带上 args / summary，点开那一步才看得到参数与返回（§255）。 */
function normTimeline(meta) {
  const raw = Array.isArray(meta?.timeline) ? meta.timeline : []
  const calls = Array.isArray(meta?.toolCalls) ? meta.toolCalls : []
  const byId = new Map()
  for (const call of calls) if (call && call.id) byId.set(call.id, call)
  const rows = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || !item.kind) continue
    const call = item.kind === 'tool' ? byId.get(item.id) : null
    if (item.kind === 'tool' && item.id) seen.add(String(item.id))
    rows.push({
      kind: item.kind,
      at: Number(item.atMs) || 0,
      text: String(item.text || ''),
      name: String(item.name || ''),
      toolId: String(item.toolId || ''),
      id: String(item.id || ''),
      args: call && call.args && typeof call.args === 'object' ? call.args : null,
      status: String(call?.status || (item.kind === 'tool' ? 'done' : '')),
      summary: String(call?.summary || ''),
      durationMs: Number(call?.durationMs) || 0,
      // 题卡也是时间线里的一步（网页端 run-flow-item is-clarify 同一套口径）
      state: String(item.state || ''),
      answer: String(item.answer || ''),
      step: Number(item.step) || 0,
      mode: String(item.mode || ''),
    })
  }
  // 早期落库的消息只有 toolCalls 没有 timeline：别让这几步整段消失
  const orphans = calls.filter((call) => call && call.id && !seen.has(String(call.id)))
  if (orphans.length) {
    let at = rows.reduce((max, r) => Math.max(max, r.at), 0)
    for (const call of orphans) {
      at += 1
      rows.push({
        kind: 'tool',
        at,
        text: '',
        name: String(call.name || ''),
        toolId: String(call.toolId || ''),
        id: String(call.id),
        args: call.args && typeof call.args === 'object' ? call.args : null,
        status: String(call.status || 'done'),
        summary: String(call.summary || ''),
        durationMs: Number(call.durationMs) || 0,
      })
    }
  }
  return rows
}

/** 子 Agent 分支挂到代理项下面；没有对应代理项就补一条「并行子 Agent」 */
function attachSubflows(rows, subflows) {
  const list = Array.isArray(subflows) ? subflows.filter((s) => s && s.key) : []
  if (!list.length) return rows
  const host = [...rows].reverse().find((r) => r.kind === 'tool' && /子 Agent|agent\.spawn/i.test(`${r.name} ${r.toolId}`))
  const subs = list.map((s) => {
    let line = String(s.note || s.summary || s.lastText || lastTextOf(s) || '').replace(/\s+/g, ' ').slice(0, 140).trim()
    // 只是把状态词重复一遍的摘要没信息量，右边已经写了「已完成 · N 步」
    if (/^(已完成|完成|进行中|已结束|已中止)[。.]?$/.test(line)) line = ''
    return {
      title: s.title || s.key,
      status: String(s.status || ''),
      steps: Array.isArray(s.timeline) ? s.timeline.length : 0,
      line,
    }
  })
  if (host) host.subs = subs
  else rows.push({ kind: 'tool', at: rows.length ? rows[rows.length - 1].at : 0, text: '', name: '并行子 Agent', toolId: 'agent.spawn', status: 'done', summary: '', durationMs: 0, subs })
  return rows
}

/** 子 Agent 分支的最后一句话，用来做一行摘要 */
function lastTextOf(branch) {
  const rows = Array.isArray(branch?.timeline) ? branch.timeline : []
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const t = String(rows[i]?.text || '').trim()
    if (t) return t
  }
  return ''
}

/** 预览只留能读的字：剥掉代码块和 markdown 记号，压成一行 */
function procCleanText(text) {
  return String(text || '')
    .replace(/```[\s\S]*/g, ' ')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 收起条上的一句话：跑着取最新一段（尾巴），收尾取首句 —— 和网页端 livePreview / firstLinePreview 一致 */
function procPreviewText(text, running, max = 46) {
  const all = procCleanText(text)
  if (!all) return ''
  if (running) {
    if (all.length <= max) return all
    // 跑动中给的是「当下这一句」的尾巴，从标点/空格处起，别把词切一半
    let tail = all.slice(-max)
    const cut = tail.search(/[\s，。、；：！？,.;:]/)
    if (cut >= 0 && cut < max - 8) tail = tail.slice(cut + 1)
    return `…${tail.trimStart()}`
  }
  const first = all.split(/(?<=[。！？!?；;])/)[0] || all
  const one = first.length <= 2 && all.length > first.length ? all : first
  return one.length > max ? `${one.slice(0, max).trimEnd()}…` : one
}

/** 最新一步的可读结果：思考给句子，工具给「工具 · 结果」，别把调试字段搬上来 */
function procPreviewOf(steps, running) {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const r = steps[i]
    if (r.kind === 'reasoning' || r.kind === 'progress') {
      const t = procPreviewText(r.text, running)
      if (t) return t
      continue
    }
    if (r.kind === 'tool') {
      const name = toolLabel(r)
      const sum = cleanSummary(r.summary)
      if (r.status === 'running') return `${name} · 进行中`
      if (r.status === 'error') return `${name} · 失败`
      return sum ? `${name} · ${sum}` : name
    }
  }
  return ''
}

/** 折叠条标题：一条思考写「思考中 / 已思考 · 时长」，多步写「执行中 / 执行过程 · N 步 · 时长」，
    后面统一跟一句最新预览 —— 收起时也能看见进度 */
function procTitle(rows, running, elapsedMs = 0) {
  const steps = rows.filter((r) => r.kind !== 'clarify')
  // 题卡这一步的 at 是本端补的占位，不进时长统计
  const timed = steps.reduce((max, r) => Math.max(max, Number(r.at) || 0), 0)
  // 题卡在等答就是不跑也不思考：标题直接说清现在要人做的一件事
  const asking = rows.some((r) => r.kind === 'clarify' && clarifyStateOf(r) === 'pending')
  const thinkOnly = !asking && steps.length === 1 && steps[0].kind === 'reasoning'
  const head = asking
    ? '等你选一下'
    : thinkOnly
      ? (running ? '思考中' : '已思考')
      : (running ? '执行中' : '执行过程')
  const bits = []
  if (!thinkOnly) bits.push(`${rows.length} 步`)
  // §276 跑着的时候给一个按秒走的计数（豆包也是「思考中 3 秒」那种），
  // 收尾后换成整轮总时长。秒数只整数，不挂 0.0s。
  if (running && elapsedMs > 0) bits.push(`${Math.max(1, Math.round(elapsedMs / 1000))}s`)
  else if (timed > 0) bits.push(fmtWall(timed))
  return { head, tail: bits.join(' · '), preview: procPreviewOf(steps, running) }
}

/** 构造折叠条 + 时间轴。opts.open 决定初始展开；有待答的题卡一定摊开 */
function buildProc(rows, opts = {}) {
  const items = Array.isArray(rows) ? rows.filter((r) => r && r.kind) : []
  if (!items.length) return null
  const asking = items.some((r) => r.kind === 'clarify' && clarifyStateOf(r) === 'pending')
  const open = Boolean(opts.open) || asking
  const box = document.createElement('div')
  box.className = 'proc'
  box.dataset.open = open ? '1' : '0'
  if (open) box.classList.add('is-open')

  const bar = document.createElement('button')
  bar.type = 'button'
  bar.className = 'proc-bar'
  bar.setAttribute('aria-expanded', open ? 'true' : 'false')
  bar.innerHTML = `<span class="ico">${ICO_LAYERS}</span><span class="t"></span><span class="chev">${ICO_CHEV_MINI}</span>`
  const body = document.createElement('div')
  body.className = 'proc-body'
  if (!open) body.hidden = true

  bar.addEventListener('click', () => {
    const show = box.dataset.open !== '1'
    box.dataset.open = show ? '1' : '0'
    box.classList.toggle('is-open', show)
    body.hidden = !show
    bar.setAttribute('aria-expanded', show ? 'true' : 'false')
    // 收起时不画条目省一次重排；展开时按当前数据补画，再滑到最下面
    if (show) paintProc(box, box._rows || [], box._running)
  })

  // 步骤点一下展开全文、再点收起。展开的是"这一条"，不是整个块
  box._full = new Set()
  body.addEventListener('click', (e) => {
    // 题卡这一步里面的选项先吃掉点击：它不是一个可折叠的步骤
    if (handleClarifyClick(box, e)) return
    const row = e.target.closest('.pi[data-i]')
    if (!row) return
    const i = Number(row.dataset.i)
    if (!Number.isFinite(i)) return
    if (row.dataset.full === '1') {
      row.dataset.full = '0'
      box._full.delete(i)
    } else {
      row.dataset.full = '1'
      box._full.add(i)
    }
    // 工具那一步的明细是现铺的（参数/返回），思考与进度靠 CSS 放开行数就够
    if (row.classList.contains('is-tool') && row.querySelector('.pi-chev')) paintProc(box, box._rows || [], box._running)
  })
  box.append(bar, body)
  paintProc(box, items, Boolean(opts.running))
  return box
}

/** 摊开这条时间线（题卡在场时必须这样，否则选项藏在折叠条里） */
function openProc(box) {
  if (!box) return
  box.dataset.open = '1'
  box.classList.add('is-open')
  const bar = box.querySelector('.proc-bar')
  if (bar) bar.setAttribute('aria-expanded', 'true')
  const body = box.querySelector('.proc-body')
  if (body) body.hidden = false
}

/** 跑动中的秒数：每秒只重画标题那一块（差分之后很便宜），停下或节点被移除就自动收摊 */
function startProcTick(box) {
  if (box._tick) return
  box._tick = setInterval(() => {
    if (!box.isConnected || !box.classList.contains('is-run')) {
      clearInterval(box._tick)
      box._tick = 0
      return
    }
    paintProc(box, box._rows || [], true)
  }, 1000)
}

/** 一行的指纹：只要它不变，这一行的 DOM 就原地不动。
    §276 流式时每 120ms 重画一次，之前是整段 innerHTML 重建（12 行全灭全生，布局抖、选区丢、
    手机上一次 3~5ms）；现在只重建「真的变了」的那一两行，其余原样留着。 */
function procRowSig(item, idx, full) {
  const state = item.kind === 'clarify' ? clarifyStateOf(item) : String(item.status || '')
  const subs = Array.isArray(item.subs)
    ? item.subs.map((s) => `${s.title}|${s.status}|${s.steps || 0}|${String(s.line || '').length}`).join(',')
    : ''
  return [
    item.kind,
    idx,
    full ? 1 : 0,
    state,
    String(item.text || '').length,
    item.kind === 'tool' ? `${String(item.summary || '').length}:${cleanSummary(item.summary) ? 1 : 0}:${payloadText(item.args) ? 1 : 0}` : '',
    item.durationMs >= 100 ? Math.round(item.durationMs) : 0,
    subs,
    // 题卡答完要就地换文案：答案里有什么、选了哪几项都进指纹
    item.kind === 'clarify' ? `${String(item.answer || '').length}:${item.picked ? Object.keys(item.picked).length : 0}` : '',
  ].join('|')
}

/** 把一行 html 变成节点（template 不触发样式与布局，比 div.innerHTML 更省） */
function procRowNode(html, sig) {
  const tpl = document.createElement('template')
  tpl.innerHTML = html
  const el = tpl.content.firstElementChild
  if (el) el._sig = sig
  return el
}

/** 按「位置 + 指纹」把条目补进 body：没变的跳过，变了的只换那一个节点 */
function paintProcRows(body, descs) {
  for (let i = 0; i < descs.length; i += 1) {
    const d = descs[i]
    const cur = body.children[i]
    if (cur && cur._sig === d.sig) continue
    const next = procRowNode(d.html, d.sig)
    if (!next) continue
    if (cur) body.replaceChild(next, cur)
    else body.appendChild(next)
  }
  while (body.children.length > descs.length) body.lastElementChild.remove()
}

/** 重画标题与条目（流式增量会反复调用，只动文字不动骨架） */
function paintProc(box, rows, running) {
  if (!box) return
  // 收起状态摆着不画，展开时靠这两个字段补画
  box._rows = rows
  box._running = Boolean(running)
  const items = rows.filter((r) => r && r.kind)
  // 面板答完要就地重画这一步：把所属的时间线记在行上，收起面板时不必去猜是哪一块
  for (const r of items) r._box = box
  if (items.some((r) => r.kind === 'clarify' && clarifyStateOf(r) === 'pending')) openProc(box)
  box.classList.toggle('is-run', Boolean(running))
  // 跑着的时候每秒把标题（秒数、预览）刷一次；停下就自己退场
  if (running && box._startedAt) startProcTick(box)
  const elapsed = box._startedAt ? Date.now() - box._startedAt : 0
  const { head, tail, preview } = procTitle(items, running, elapsed)
  const t = box.querySelector('.proc-bar .t')
  if (t) {
    // 标题三段的字都进指纹：没变就别写 innerHTML（写一次就换一批节点）
    const sig = `${head}\u0001${tail}\u0001${preview}`
    if (t._sig !== sig) {
      t._sig = sig
      t.innerHTML = `<b>${esc(head)}</b>${tail ? `<em>${esc(tail)}</em>` : ''}${preview ? `<span class="pv">${esc(preview)}</span>` : ''}`
    }
  }
  const body = box.querySelector('.proc-body')
  if (!body || body.hidden) return
  // 题卡在等答就整段摊开，别把这一步截在「最后 12 步」之外
  const asking = items.some((r) => r.kind === 'clarify' && clarifyStateOf(r) === 'pending')
  const cut = asking || items.length <= 12 ? 0 : items.length - 12
  const shown = cut ? items.slice(cut) : items
  const descs = []
  if (cut) {
    descs.push({
      sig: `more|${cut}`,
      html: `<div class="pi is-think"><div class="row"><div class="txt">还有 ${cut} 步在前面的记录里</div></div></div>`,
    })
  }
  for (let i = 0; i < shown.length; i += 1) {
    const idx = cut + i
    const full = Boolean(box._full?.has(idx))
    descs.push({ sig: procRowSig(shown[i], idx, full), html: procItemHtml(shown[i], idx, full) })
  }
  paintProcRows(body, descs)
  // 正在跑就跟到最后（已经贴底就别再读一次 scrollHeight 逼布局）；历史回看停在顶部
  if (running) {
    if (body.scrollTop + body.clientHeight < body.scrollHeight - 4) body.scrollTop = body.scrollHeight
  } else if (body.scrollTop !== 0) {
    body.scrollTop = 0
  }
}

function procItemHtml(item, idx = -1, full = false) {
  // §276 每行右列那个「+12.4s」不再画：一是手机屏窄，二是它把每条换行挤成两行，
  // 三是相对开始时间的数字对人没用（真要核对，工具行本身带耗时）。
  const at = ''
  const who = idx >= 0 ? ` data-i="${idx}"${full ? ' data-full="1"' : ''}` : ''
  if (item.kind === 'reasoning') {
    const tip = `思考 · ${String(item.text || '').length} 字`
    return `<div class="pi is-think"${who} data-tip="${esc(tip)}"><div class="pi-r"><div class="pi-t">${esc(item.text)}</div></div></div>`
  }
  if (item.kind === 'progress') {
    const tip = `进度 · ${String(item.text || '').length} 字`
    return `<div class="pi is-say"${who} data-tip="${esc(tip)}"><div class="pi-r"><div class="pi-t">${esc(item.text)}</div></div></div>`
  }
  if (item.kind === 'clarify') return clarifyItemHtml(item, at, who)
  const name = esc(toolLabel(item))
  const bits = []
  const sum = cleanSummary(item.summary) || toolHint(item)
  if (sum) bits.push(esc(sum))
  // 0.0s 这种没意义的耗时别占位置
  if (item.durationMs >= 100) bits.push(esc(fmtWall(item.durationMs)))
  const res = bits.length ? `<span class="pi-x"> · ${bits.join(' · ')}</span>` : ''
  const cls = ['pi', 'is-tool']
  if (item.status === 'running') cls.push('is-run')
  if (item.status === 'error') cls.push('is-err')
  // 按住这一步能看到：调了什么、成没成、花了多久
  const state = item.status === 'running' ? '进行中' : item.status === 'error' ? '失败' : '已完成'
  const tipBits = [toolLabel(item), state]
  if (item.durationMs >= 100) tipBits.push(fmtWall(item.durationMs))
  if (Array.isArray(item.subs) && item.subs.length) tipBits.push(`${item.subs.length} 个子 Agent`)
  const tip = `data-tip="${esc(tipBits.join(' · '))}"`
  // §255 工具这行点开是「参数 + 返回」，和网页端 toolDetailHtml 同一个意思
  const argsText = payloadText(item.args)
  const outText = payloadText(item.summary)
  const hasDetail = Boolean(argsText || outText)
  const chev = hasDetail ? `<span class="pi-chev">${ICO_CHEV_MINI}</span>` : ''
  let det = ''
  if (full && hasDetail) {
    const outLabel = item.status === 'error' ? '错误' : '返回'
    const outBlock = outText
      ? `<div class="pi-kv"><span class="pi-k">${outLabel}</span><pre>${esc(payloadCut(outText))}</pre></div>`
      : `<div class="pi-kv"><span class="pi-k">${outLabel}</span><pre>${item.status === 'running' ? '这一步还在跑，返回后补上' : '没有返回内容'}</pre></div>`
    det = `<div class="pi-det">${
      argsText ? `<div class="pi-kv"><span class="pi-k">参数</span><pre>${esc(payloadCut(argsText))}</pre></div>` : ''
    }${outBlock}</div>`
  }
  let sub = ''
  if (Array.isArray(item.subs) && item.subs.length) {
    sub = item.subs.map((s) => {
      const done = /succeed|done|完成/i.test(s.status)
      const run = /run|active|pending|queue/i.test(s.status)
      const dot = done ? '' : run ? ' is-run' : ' is-err'
      const meta = [done ? '已完成' : run ? '进行中' : s.status || '', s.steps ? `${s.steps} 步` : ''].filter(Boolean).join(' · ')
      return `<div class="pi-sub"><div class="pi-hd"><span class="pi-dot${dot}"></span><span>${esc(s.title)}</span><span class="pi-meta">${esc(meta)}</span></div>${s.line ? `<div class="pi-ln">${esc(s.line)}</div>` : ''}</div>`
    }).join('')
  }
  return `<div class="${cls.join(' ')}"${who} ${tip}><div class="pi-r"><div class="pi-t"><span class="pi-n">${name}</span>${res}</div>${chev}</div>${det}${sub}</div>`
}

/** 多步澄清的中间作答：服务端落库时带 meta.clarifyFlowId（chat.ts 的续跑分支），
    它只作为续跑的上下文，不进聊天记录。网页端 isHiddenClarifyStep 同一口径。 */
function isHiddenClarifyStep(row) {
  const meta = row?.meta
  if (!meta || typeof meta !== 'object') return false
  return row.role === 'user' && Boolean(meta.clarifyFlowId)
}

/** 时间线里的题卡这一步：状态词 + 问句 + 一个「去选择」入口；选项从底部弹出（§264）。
    答完就收成「你的选择」，不再往正文里堆一片按钮。 */
function clarifyItemHtml(item, at, who) {
  void at // 题卡这一步不打时间：它什么时候来的不重要，重要的是现在在等谁
  const state = clarifyStateOf(item)
  const questions = clarifyQuestionsOf(item.clarify)
  const head = state === 'answered' ? '已确认' : state === 'cancelled' ? '已取消' : '正在询问用户'
  const first = String(questions[0]?.question || item.text || '').replace(/\s+/g, ' ').trim()
  const line = first ? `<div class="pi-ask-q0">${esc(first)}</div>` : ''
  const body = state === 'pending'
    ? '<button class="pi-ask-go" type="button" data-ask-open="1">去选择</button>'
    : `<div class="pi-ask-pick"><span class="pi-ask-k">你的选择</span><span class="pi-ask-v">${esc(String(item.answer || '').trim() || '—')}</span></div>`
  return `<div class="pi is-ask is-${state}"${who} data-tip="题卡 · ${esc(head)}"><div class="pi-ask-hd"><span class="pi-ask-state">${esc(head)}</span></div>${line}<div class="pi-ask-body">${body}</div></div>`
}

/* ══════════════════════════════ 题型面板（§264）
   ask_user / clarify 的选择从底部弹出：面板盖在输入区之上，点遮罩或返回键收起。
   时间线那一步只留状态与结果，面板负责点。两者共用 row.state / row.picked / row.answer，
   收起来再打开选择不丢。 */

let askRow = null
let askOpenedAt = 0
/** 多题分页：一题一页，左右滑翻，序号跟着走（§265） */
const ASK = { index: 0, pages: 0 }
let askSwipe = null

function askSheetParts() {
  return { mask: $('ask-mask'), body: $('ask-body') }
}

function askNeedSend(questions) {
  return questions.length > 1 || questions.some((q) => clarifyKindOf(q) === 'multiple')
}

function openAskSheet(row) {
  const { mask, body } = askSheetParts()
  if (!mask || !body || !row || clarifyStateOf(row) !== 'pending') return
  askRow = row
  ASK.index = 0
  renderAskSheet(false)
  mask.hidden = false
  layoutAskTrack()
  // 多题里已经答过前面的，直接落在第一道没答的题上（面板亮出来之后才量得到宽度）
  const qs = clarifyQuestionsOf(row.clarify)
  const blank = qs.findIndex((_, qi) => !clarifyPickedOf(row, qi))
  askGoto(qs.length > 1 && blank > 0 ? blank : 0, false)
  askOpenedAt = Date.now()
  closeSheet?.() // 长按动作卡那层不跟着留在后面
}

function closeAskSheet() {
  const { mask } = askSheetParts()
  askRow = null
  askSwipe = null
  if (mask) mask.hidden = true
}

/** 面板内容：一题一页横排，页高按最高那页定住（否则翻题时面板跟着跳） */
function renderAskSheet(keepIndex = true) {
  const row = askRow
  const { body } = askSheetParts()
  if (!body || !row || clarifyStateOf(row) !== 'pending') return
  const questions = clarifyQuestionsOf(row.clarify)
  const multi = questions.length > 1
  const needSend = askNeedSend(questions)
  const pages = questions.map((q, qi) => {
    const kind = clarifyKindOf(q)
    const picked = clarifyPickedOf(row, qi)
    const qtext = String(q.question || '').replace(/\s+/g, ' ').trim()
    let inner = qtext ? `<div class="ask-q">${esc(qtext)}</div>` : ''
    if (kind === 'text') {
      const hold = String(q.placeholder || '').trim() || '写一句'
      inner += `<div class="ask-row"><input class="ask-input" type="text" data-ask-input="${qi}" value="${esc(picked)}" placeholder="${esc(hold)}" autocomplete="off" /></div>`
    } else {
      const opts = (Array.isArray(q.options) ? q.options : []).map((o) => {
        const label = String(o?.label || '').trim()
        if (!label) return ''
        const on = kind === 'multiple' ? picked.split('、').includes(label) : picked === label
        const desc = String(o?.description || '').trim()
        return `<button class="ask-opt${on ? ' is-picked' : ''}" type="button" data-ask-opt="${qi}" data-ask-label="${esc(label)}" aria-pressed="${on ? 'true' : 'false'}">`
          + `<span class="ask-l">${esc(label)}</span>`
          + (o?.recommended ? '<span class="ask-rec">推荐</span>' : '')
          + (desc ? `<span class="ask-d">${esc(desc)}</span>` : '')
          + '</button>'
      }).join('')
      inner += `<div class="ask-opts">${opts}</div>`
    }
    return `<div class="ask-page" data-qi="${qi}">${inner}</div>`
  })
  const ready = questions.every((_, qi) => clarifyPickedOf(row, qi))
  const head = (multi || needSend)
    ? `<div class="ask-head"><span class="ask-n">${multi ? `第 ${ASK.index + 1} / ${questions.length} 题` : ''}</span>${needSend ? `<button class="ask-send" type="button" data-ask-send="1"${ready ? '' : ' disabled'}>发送</button>` : ''}</div>`
    : ''
  body.innerHTML = `${head}<div class="ask-track" id="ask-track">${pages.join('')}</div>`
  ASK.pages = questions.length
  ASK.index = keepIndex ? Math.min(ASK.index, questions.length - 1) : 0
  // 面板收着的时候量不到高度，等亮出来再定高（openAskSheet 里补一次）
  if (!$('ask-mask').hidden) {
    layoutAskTrack()
    askGoto(ASK.index, false)
  }
}

/** 各题高度不一样：先把每页的自然高度量出来，再用最高那页把轮播定高 */
function askCapHeight() {
  const appH = document.getElementById('app')?.clientHeight || 720
  return Math.max(260, Math.round(appH * 0.62))
}

/** 这一页铺开要多高（临时松掉定高去量，量完还原） */
function askNatureHeight(page) {
  const track = document.getElementById('ask-track')
  if (!page || !track) return 0
  const keepTrack = track.style.height
  const keepMax = page.style.maxHeight
  const keepAlign = page.style.alignSelf
  track.style.height = 'auto'
  page.style.maxHeight = 'none'
  // 同一行里别被最高的那页拉高，松开拉伸量到这一页自己的高度
  page.style.alignSelf = 'flex-start'
  const h = page.offsetHeight
  page.style.alignSelf = keepAlign
  track.style.height = keepTrack
  page.style.maxHeight = keepMax
  return h
}

/** 按当前这一页定高：页短就不留大片空白，页长到一半屏高就自己滚 */
function applyAskHeight(i) {
  const track = document.getElementById('ask-track')
  if (!track) return
  const pages = [...track.querySelectorAll('.ask-page')]
  if (pages.length < 2) {
    track.style.height = ''
    pages.forEach((p) => { p.style.maxHeight = '' })
    return
  }
  const cap = askCapHeight()
  const h = Math.min(cap, askNatureHeight(pages[i] || pages[0]) || cap)
  track.style.height = `${h}px`
  pages.forEach((p) => { p.style.maxHeight = `${h}px` })
}

function layoutAskTrack() {
  applyAskHeight(ASK.index || 0)
}

/** 翻到第 i 题；animate=false 时不播位移（首帧、重铺后直接落位） */
function askGoto(i, animate = true) {
  const track = document.getElementById('ask-track')
  if (!track || !ASK.pages) return
  const idx = Math.max(0, Math.min(ASK.pages - 1, i))
  ASK.index = idx
  const pages = [...track.children]
  track.style.transition = animate ? '' : 'none'
  track.style.transform = `translate3d(${-idx * (track.clientWidth || 1)}px, 0, 0)`
  if (!animate) {
    void track.offsetWidth
    track.style.transition = ''
  }
  pages.forEach((p, k) => p.classList.toggle('is-cur', k === idx))
  applyAskHeight(idx)
  const n = document.querySelector('#ask-sheet .ask-n')
  if (n && ASK.pages > 1) n.textContent = `第 ${idx + 1} / ${ASK.pages} 题`
  if (pages[idx]) pages[idx].scrollTop = 0
}

/** 交完这一页就往后翻到第一道没答的题；没有就留在原地等「发送」 */
function askAdvance(from) {
  const row = askRow
  if (!row) return
  const qs = clarifyQuestionsOf(row.clarify)
  if (qs.length < 2) return
  let next = -1
  for (let i = from + 1; i < qs.length; i += 1) {
    if (!clarifyPickedOf(row, i)) { next = i; break }
  }
  if (next < 0) next = qs.findIndex((_, i) => !clarifyPickedOf(row, i))
  if (next >= 0 && next !== from) askGoto(next)
}

/** 多选就地翻亮后只对一次「发送」的可用状态 */
function syncAskSend(row) {
  const { body } = askSheetParts()
  const send = body?.querySelector('.ask-send')
  if (!send || !row) return
  const questions = clarifyQuestionsOf(row.clarify)
  send.disabled = questions.some((_, qi) => !clarifyPickedOf(row, qi))
}

/* ── 左右滑翻题：手里这段横滑归面板，抽屉那边在同一时间点已经让路（见 beginAt） */
function askSwipeStart(e) {
  const track = document.getElementById('ask-track')
  if (!track || ASK.pages < 2) return
  if (!e.target.closest?.('.ask-track')) return
  // 输入框里横滑是在移光标，不抢
  if (e.target.closest?.('.ask-input')) return
  askSwipe = { x: e.clientX, y: e.clientY, dx: 0, decided: false, w: track.clientWidth || 1 }
}

function askSwipeMove(e) {
  if (!askSwipe) return
  const dx = e.clientX - askSwipe.x
  const dy = e.clientY - askSwipe.y
  if (!askSwipe.decided) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
    // 竖向优先：手指是想上下滚这一页，横滑让开
    if (Math.abs(dy) > Math.abs(dx)) { askSwipe = null; return }
    askSwipe.decided = true
  }
  askSwipe.dx = dx
  const track = document.getElementById('ask-track')
  if (!track) return
  const edge = (ASK.index === 0 && dx > 0) || (ASK.index === ASK.pages - 1 && dx < 0)
  const off = edge ? dx * 0.32 : dx
  track.style.transition = 'none'
  track.style.transform = `translate3d(${-ASK.index * askSwipe.w + off}px, 0, 0)`
  if (e.cancelable) e.preventDefault()
}

function askSwipeEnd() {
  if (!askSwipe) return
  const s = askSwipe
  askSwipe = null
  const track = document.getElementById('ask-track')
  if (track) track.style.transition = ''
  if (!s.decided) return
  const pass = Math.abs(s.dx) > s.w * 0.16
  if (pass) askGoto(ASK.index + (s.dx < 0 ? 1 : -1))
  else askGoto(ASK.index)
}

function submitAsk(values, text) {
  const row = askRow
  if (!row) return
  finishClarifyRow(row, values, text)
}

function handleAskClick(e) {
  const opt = e.target.closest?.('.ask-opt')
  if (opt && askRow) {
    const qi = Number(opt.dataset.askOpt) || 0
    const label = String(opt.dataset.askLabel || '').trim()
    const questions = clarifyQuestionsOf(askRow.clarify)
    const q = questions[qi]
    if (!q || !label) return
    if (clarifyKindOf(q) === 'multiple') {
      const picked = clarifyPickedOf(askRow, qi)
      const list = picked ? picked.split('、') : []
      const at = list.indexOf(label)
      if (at >= 0) list.splice(at, 1)
      else list.push(label)
      clarifySetPicked(askRow, qi, list.join('、'))
      const on = list.includes(label)
      opt.classList.toggle('is-picked', on)
      opt.setAttribute('aria-pressed', on ? 'true' : 'false')
      syncAskSend(askRow)
      return
    }
    clarifySetPicked(askRow, qi, label)
    if (!askNeedSend(questions)) {
      submitAsk([label], label)
      return
    }
    renderAskSheet()
    askAdvance(qi)
    return
  }
  if (e.target.closest?.('.ask-send') && askRow) {
    const questions = clarifyQuestionsOf(askRow.clarify)
    const values = questions.map((_, qi) => clarifyPickedOf(askRow, qi))
    if (values.some((v) => !v)) return
    const text = questions.length === 1
      ? values[0]
      : `我确认了以下信息：\n${questions.map((q, qi) => `- 第${qi + 1}步（${String(q.question || '').trim()}）：${values[qi]}`).join('\n')}`
    submitAsk(values, text)
  }
}

/** 填空回车即答：单题直接交，多题只记下这一步等「发送」 */
/** 填空：单题回车即交；多题里回车记下这一页、往后翻到下一道没答的 */
function handleAskInput(input, enter) {
  if (!askRow || !input) return
  const qi = Number(input.dataset.askInput) || 0
  const value = String(input.value || '').trim()
  clarifySetPicked(askRow, qi, value)
  syncAskSend(askRow)
  // 填空会换行变高，跟着把这一页的高度量一遍
  if (ASK.pages > 1) applyAskHeight(qi)
  if (!enter || !value) return
  const questions = clarifyQuestionsOf(askRow.clarify)
  if (askNeedSend(questions)) { askAdvance(qi); return }
  submitAsk([value], value)
}

/** 应答式入口：点时间线那一步的「去选择」走 handleClarifyClick（见下） */

/** 编排进度（「全部子 Agent 已完成」）不是回答，收成一行状态 */
function quietNode(text, running) {
  const wrap = document.createElement('div')
  wrap.className = `msg ai quiet${running ? ' is-run' : ''}`
  wrap.innerHTML = `<span class="q-dot"></span><span></span>`
  wrap.lastElementChild.textContent = text
  return wrap
}

function addQuiet(text, running) {
  const wrap = quietNode(text, running)
  $('msgs').append(wrap)
  updateChatEmpty()
  scrollBottom()
  return wrap
}

/* ══════════════════════════════ 骨架屏
   网络慢时先把版式占住：形状照着真消息画，数据到了原地替换，不跳高度。
   真消息是「AI 无底色长文 + 用户实心气泡 + 一条操作行」，
   骨架也照这个骨架画：文字行按 29px 一排（正文 17/1.7 的行高），
   AI 末尾留一条操作行的位置，用户气泡用同一份主色。 */

function skeletonActions() {
  return '<div class="sk-actions"><span class="sk"></span><span class="sk"></span><span class="sk"></span><span class="sk"></span></div>'
}

function skeletonMessages(count = 3) {
  const html = []
  for (let i = 0; i < count; i += 1) {
    if (i === 0) html.push('<div class="sk-time"><span class="sk"></span></div>')
    const user = i === 1
    if (user) {
      html.push(`<div class="sk-msg is-user"><div class="sk-card">
        <div class="sk sk-line w86"></div>
        <div class="sk sk-line w52"></div>
      </div></div>`)
      continue
    }
    const lines = i === 0 ? ['w96', 'w100', 'w88', 'w42'] : ['w100', 'w94', 'w98', 'w76', 'w34']
    html.push(`<div class="sk-msg">
      <div class="sk sk-proc"></div>
      <div class="sk-card">
        ${lines.map((w) => `<div class="sk sk-line ${w}"></div>`).join('')}
        ${skeletonActions()}
      </div>
    </div>`)
  }
  return html.join('')
}

function skeletonSessions(count = 5) {
  const html = []
  for (let i = 0; i < count; i += 1) {
    html.push(`<li class="sk-session">
      <span class="sk sk-ico"></span>
      <div class="sk-body">
        <div class="row"><div class="sk sk-line"></div><div class="sk sk-line"></div></div>
        <div class="sk sk-line w58"></div>
      </div>
    </li>`)
  }
  return html.join('')
}

/** 抽屉「最近」：22px 图标 + 一行标题，尺寸跟真行一致 */
function skeletonDrawerRows(count = 3) {
  return Array.from({ length: count }, () => '<div class="sk-drawer"><span class="sk sk-ico"></span><div class="sk sk-line"></div></div>').join('')
}

/** 云空间 / 朗读方案这类「图标 + 主副两行」的列表 */
function skeletonSpaceRows(count = 5) {
  return Array.from({ length: count }, () => '<div class="sk-space"><span class="sk sk-ico"></span><div class="sk-body"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>').join('')
}

/** 行内数值位：我的页「云空间 12 个」「系统默认」这类，值没回来先占这一格 */
const SK_INLINE = '<i class="sk sk-inline" aria-hidden="true"></i>'

/* ══════════════════════════════ 消息 */

/* §262 题卡（ask_user / clarify）：豆包那一版是一组能点的方向 —— 单选点一下就走，
   多选点完按「发送」，填空直接写；一次下发多题时按顺序铺在同一张卡里，最后统一提交。
   答案走隐藏续跑（clarifyFlowId / clarifyStep / clarifyRootMessageId），不占一条用户气泡。 */
function clarifyQuestionsOf(clarify) {
  const list = Array.isArray(clarify?.questions) && clarify.questions.length
    ? clarify.questions
    : [{
        question: clarify?.question || '',
        options: Array.isArray(clarify?.options) ? clarify.options : [],
        kind: clarify?.kind || 'single',
        allowCustom: clarify?.allowCustom !== false,
        placeholder: clarify?.placeholder || '',
      }]
  return list.filter((q) => q && typeof q === 'object')
}

function clarifyKindOf(q) {
  const kind = String(q?.kind || 'single')
  if (kind === 'multiple') return 'multiple'
  if (kind === 'text') return 'text'
  return 'single'
}

/* 题卡是时间线里的一步，不是正文下面另挂一张卡。
   网页端把 clarify 收进 run-flow-item is-clarify（状态词 + 问句 + 选完的答案），
   手机端把状态、问句、能点的选项合在同一步里：点了就走，就地收成「你的选择」。 */

function clarifyStateOf(row) {
  const s = String(row?.state || '').trim()
  if (s === 'answered' || s === 'cancelled') return s
  return row?.clarify ? 'pending' : (s || 'pending')
}

function clarifyPickedOf(row, index) {
  const map = row?.picked
  return map ? String(map[index] || '').trim() : ''
}

function clarifySetPicked(row, index, value) {
  if (!row.picked) row.picked = {}
  const v = String(value || '').trim()
  if (v) row.picked[index] = v
  else delete row.picked[index]
}

/** 答完这一步：状态与答案写回这一行，就地重画那一步，不新增节点、不占用户气泡 */
function finishClarifyRow(row, answers, text) {
  row.state = 'answered'
  row.answer = answers.join('、')
  // 本端已经交过了：服务端快照再来时别再把它当成一道待答的题补回来
  if (liveRows.includes(row) || liveClarifyAsk) liveClarifyAsk = null
  if (askRow === row) closeAskSheet()
  const box = row._box
  if (box) paintProc(box, box._rows || [], box._running)
  void sendClarifyAnswer(row.ctx || {}, text)
}

/** 把一张待答的题卡落成时间线里的一步：已有待答的那一步就补内容，没有就新起一步 */
function attachClarifyStep(timeline, clarify, ctx = {}) {
  if (!Array.isArray(timeline) || !clarify || typeof clarify !== 'object') return null
  const question = String(clarifyQuestionsOf(clarify)[0]?.question || clarify.question || '').replace(/\s+/g, ' ').trim()
  let row = null
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    if (timeline[i]?.kind === 'clarify' && clarifyStateOf(timeline[i]) === 'pending') { row = timeline[i]; break }
  }
  if (row) {
    row.clarify = clarify
    row.ctx = ctx
    if (!row.text) row.text = question
    return row
  }
  const at = timeline.reduce((max, r) => Math.max(max, Number(r.at) || 0), 0) + 1
  row = {
    kind: 'clarify',
    at,
    text: question,
    state: 'pending',
    answer: '',
    step: Number(clarify.index) + 1 || 1,
    mode: String(clarify.mode || ''),
    clarify,
    ctx,
  }
  timeline.push(row)
  return row
}

function rowOfAsk(box, el) {
  const step = el.closest?.('.pi[data-i]')
  if (!step) return null
  const i = Number(step.dataset.i)
  return Number.isFinite(i) ? (box._rows || [])[i] || null : null
}

/** 时间线里点题卡这一步：只认「去选择」，命中就吃掉点击，别让它顺带折叠步骤 */
function handleClarifyClick(box, e) {
  const go = e.target.closest?.('.pi-ask-go')
  if (!go) return false
  const row = rowOfAsk(box, go)
  if (!row || clarifyStateOf(row) !== 'pending') return true
  openAskSheet(row)
  return true
}

/** 答案走隐藏续跑：带 clarifyFlowId / clarifyStep，不额外插一条用户气泡 */
async function sendClarifyAnswer(ctx, text) {
  const flow = String(ctx?.flow || '').trim() || `cf_m_${Date.now().toString(36)}`
  const clarify = { clarifyFlowId: flow, clarifyStep: 1 }
  const root = String(ctx?.root || '').trim()
  if (/^msg_[A-Za-z0-9-]{8,80}$/.test(root)) clarify.clarifyRootMessageId = root
  try {
    await sendTurn(text, [], { hidden: true, clarify })
  } catch (err) {
    toast(err?.message || '没答上去，再点一次')
  }
}
/** 一条消息 → 一个节点（不插进 DOM）。首屏和「加载更早」共用，规则只有一份 */
function rowToNode(row, opts = {}) {
  if (!row || !row.role || row.role === 'system') return null
  // 多步澄清的中间作答只喂给 Agent，不该长成用户气泡（口径同网页端 isHiddenClarifyStep）
  if (isHiddenClarifyStep(row)) return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : {}
  // 编排进度（「全部子 Agent 已完成」）不是回答，别占一个气泡
  if (row.role === 'assistant' && (meta.progress === true || String(row.id || '').startsWith('msg_team_progress_'))) {
    return quietNode(meta.teamProgress?.note || row.text || '子 Agent 有新进展', meta.teamProgress?.active > 0)
  }
  const clean = row.role === 'assistant' ? cleanAnswer(row.text || '') : { text: row.text || '', tools: [] }
  let timeline = row.role === 'assistant' ? normTimeline(meta) : []
  // 正文里剥出来的工具调用补进时间线，过程不丢、正文不脏
  if (clean.tools.length) {
    const at = timeline.reduce((max, r) => Math.max(max, r.at), 0)
    for (const name of clean.tools) {
      timeline.push({ kind: 'tool', at, text: '', name: '', toolId: name, id: '', args: null, status: 'done', summary: '', durationMs: 0 })
    }
  }
  if (row.role === 'assistant') timeline = attachSubflows(timeline, meta.subflows)
  // 没答完的题卡：它本身就是时间线里的一步（网页端 run-flow-item is-clarify 同一套），
  // 不能挂在正文下面当一张卡，也不能因为正文为空就整条消息不画
  if (row.role === 'assistant' && meta.clarify && typeof meta.clarify === 'object') {
    attachClarifyStep(timeline, meta.clarify, {
      flow: meta.clarifyFlowId || '',
      root: meta.clarifyRootMessageId || row.id || '',
    })
  }
  const shown = clean.text || (row.role === 'assistant' && clean.tools.length
    ? '这一轮只产出了工具调用，过程已收在上面的执行记录里。'
    : '')
  if (row.role === 'assistant' && !shown && !timeline.length) return null
  return addMessage(row.role === 'user' ? 'user' : 'ai', shown, {
    meta: row.role === 'assistant' && row.model_name ? row.model_name : '',
    id: row.pending ? undefined : row.id,
    cid: row.cid || '',
    pending: row.pending || '',
    ts: Date.parse(row.createdAt || '') || 0,
    feedback: row.feedback?.rating || '',
    reported: row.reported === true,
    timeline,
    // AI 消息的 meta 里也带着本轮输入附件，那是给桌面端溯源用的，手机上不重复画一遍
    // §295 通话画面按约定不当附件画：新消息根本不会入库，旧版本写进去的也在这里滤掉
    attachments: row.role === 'user'
      ? (Array.isArray(row.meta?.attachments) ? row.meta.attachments.filter((a) => !isCallFrameAttach(a)) : undefined)
      : undefined,
    detach: opts.detach,
  })
}

// 一屏消息按同一把尺子打时间行：隔得久才打
function paintMessageRows(rows, sessionId) {
  const box = $('msgs')
  // 记下这一屏画的是哪一份：网络回来内容一样就不必再排一次
  S.painted = { sessionId: sessionId || S.sessionId, key: rowsKey(rows) }
  box.classList.remove('is-loading')
  box.innerHTML = ''
  let prevTs = 0
  for (const row of rows) {
    const node = rowToNode(row, { detach: true })
    if (!node) continue
    const ts = Date.parse(row.createdAt || '') || 0
    if (ts && (!prevTs || ts - prevTs > TIME_GAP)) {
      const sep = timeSepNode(ts)
      if (sep) box.append(sep)
    }
    box.append(node)
    if (ts) prevTs = ts
  }
  /* §173：整屏换了内容，横向偏移没有留着的理由 */
  box.scrollLeft = 0
  attachLastActions()
}

/**
 * §222 同一会话的两趟正文可能同时在飞：发消息前那一趟先发出、server 还没落库，回来得又晚，
 * 就会把"已经带上新消息"的那份盖回去，还顺手把"这条变了"的账销掉——于是游标说最新、
 * 屏上少一条，而且再也不补。只认最后一趟：后发的赢，回来的旧结果直接丢。
 */
const msgGen = new Map()

async function loadMessages(sessionId, opts = {}) {
  const box = $('msgs')
  const gen = (msgGen.get(sessionId) || 0) + 1
  msgGen.set(sessionId, gen)
  // §170：屏幕上还没有真内容，就先问本地要一份顶上去（弱网、断网、地铁里都能看）
  const blank = !box.querySelector('.msg')
  const cached = blank ? await mirrorMessages(sessionId) : null
  // §204 还没发出去的那几条：不管有没有缓存都要接在最后
  const waiting = await pendingRows(sessionId)
  if (sessionId !== S.sessionId) return
  // §298 本地有这一屏、服务端也说这条会话一个字都没变 —— 就不去要正文了
  if (cached && !opts.force) {
    await syncTick()
    // 等这一趟的工夫可能已经切走了：屏上不是这条会话，下面一个像素都不能动
    if (sessionId !== S.sessionId) return
    if (!syncDirty.all && !syncDirty.messages.has(sessionId)) {
      mirrorStat.msgHit += 1
      paintMessageRows(cached.concat(waiting), sessionId)
      markSessionRead(sessionId)
      updateChatEmpty()
      await olderRestore(sessionId)
      if (S.focus) await focusFromSearch(sessionId)
      else scrollBottom(true)
      try { await resumeIfRunning(sessionId) } catch { /* 续跑失败就退化成静态历史，下次进页面再来 */ }
      void restoreApprovals(sessionId)
      return
    }
  }
  if (cached) {
    mirrorStat.msgHit += 1
    paintMessageRows(cached.concat(waiting), sessionId)
    markSessionRead(sessionId)
    // 缓存先落地：没有搜索定位就直接停到最新一条
    if (!S.focus) scrollBottom(true)
  } else if (blank) {
    mirrorStat.msgMiss += 1
    // 先占位置：骨架的形状就是真实消息的形状，数据到了原地换掉，不闪不跳
    box.innerHTML = skeletonMessages(3)
    box.classList.add('is-loading')
  }
  updateChatEmpty()
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=30`)
    // 回来晚的那一趟：屏上已经不是这条会话，或者已经画过更新的一份 —— 这一份直接丢
    if (sessionId !== S.sessionId) return
    if (msgGen.get(sessionId) !== gen) return
    const served = Array.isArray(data?.messages) ? data.messages : []
    // 服务端已经有的（补发成功）就别再画本地那份；还没有的接在最后
    const seen = new Set(served.map((r) => r && r.id))
    const rows = served.concat(waiting.filter((w) => w && !seen.has(w.cid)))
    if (waiting.length && waiting.some((w) => w && seen.has(w.cid))) {
      void pendingSave(sessionId, waiting.filter((w) => w && !seen.has(w.cid)))
    }
    // 正在看的这一屏就是已读：本机红点只认自己看没看过
    if (sessionId === S.sessionId) markSessionRead(sessionId)
    // 屏幕上这一屏就是这一份：不用重排，只把游标和后台状态补上
    // 屏被清空过（换会话、断档后缓存作废、进来时就没有缓存）就必须真重画一遍：
    // 只看 S.painted 会以为"这一份已经画过了"，于是一屏骨架屏停在那里没人填
    const drewAlready = Boolean(cached) || !blank
    const same = drewAlready && Boolean(S.painted) && S.painted.sessionId === sessionId && S.painted.key === rowsKey(rows)
    if (!same) paintMessageRows(rows, sessionId)
    else box.classList.remove('is-loading')
    // §302 这份是服务端给的：这一屏不再是"断网空着"的那一屏
    S.offlineMiss = ''
    updateChatEmpty()
    /* §301 本机那份只增不减：这一屏是最新一页，之前真翻上去看过的更早那几页要接在前面留着，
       否则「看过 90 条、再进来一次只剩 30 条」，翻过的等于白看 */
    {
      const keep = (await mirrorMessages(sessionId)) || []
      const got = new Set(rows.map((r) => r && r.id))
      await mirrorSaveMessages(sessionId, keep.filter((r) => r && !got.has(r.id)).concat(rows))
    }
    // 这一屏已经是服务端最新：这条会话的"变了"记账销掉，下次进来不再问网络
    syncDirty.messages.delete(sessionId)
    void syncSettle()
    // 这一页翻完了还有更早的：记下游标，往上滑时去取
    S.older = { hasMore: Boolean(data?.hasMore), nextBefore: data?.nextBefore || null, loading: false, empty: false, sessionId }
    void olderSave(sessionId, S.older)
    if (!same) {
      // 搜索点进来的：先试着停在命中那条上；停不下来才按常规拉到最新
      const focused = await focusFromSearch(sessionId)
      if (!focused) scrollBottom(true)
      // §162：落到底之后再量「一条有多高」，这时视口里是真的排版结果，估高才准
      estimateMsgHeight(box)
    } else if (S.focus) {
      // 内容没变，但用户是从搜索点进来的：仍然要停到命中那条上
      await focusFromSearch(sessionId)
    }
    // 后台还在跑的回合：用快照把正文续上。它失败不该把已经画好的历史一起清掉
    try {
      await resumeIfRunning(sessionId)
    } catch { /* 续跑失败就退化成静态历史，下次进页面再来 */ }
    // 待审批按服务端现状重画：刷新、换设备、点通知回来都不会把卡弄丢
    void restoreApprovals(sessionId)
    /* §218：这一趟拉取期间服务端又落了几条（回复常比我们的拉取晚一两百毫秒）——
       屏上就会永远少那一对，用户得退出去再进来才补上。再问一次变更，还变就等一拍补拉，
       最多补两回：多了说明对面一直在写，交给下次进页面。 */
    if ((opts.settle || 0) < 3) {
      await new Promise((r) => setTimeout(r, 800))
      if (sessionId !== S.sessionId) return
      await syncTick()
      // 对面还没写完就再等：这条会话只要还在变，就把屏补到最新
      if (syncDirty.all || syncDirty.messages.has(sessionId)) {
        return loadMessages(sessionId, { ...opts, settle: (opts.settle || 0) + 1 })
      }
    }
  } catch (err) {
    // §298 这一趟是别的会话的：错误也不许写进现在这一屏，更不许把屏清空
    if (sessionId !== S.sessionId) return
    box.classList.remove('is-loading')
    if (box.querySelector('.msg')) return
    box.innerHTML = ''
    const wrap = document.createElement('div')
    wrap.className = 'msg ai'
    /* §299 连不上（断网、DNS 掉了、服务停了）走得和“服务端报错”不一样：
       不甩英文报错，也不假装这段对话没了 —— 说清楚它还没存在本机，给一次重试。
       已经存过的那几条走不到这里（上面用本机那份画完了）。 */
    const offline = !err || !err.status
    // §302 记一笔"这一屏是断网空着的"：网一回来自动补，不用等人点重试
    S.offlineMiss = offline ? sessionId : ''
    const bubble = document.createElement('div')
    bubble.className = 'bubble'
    bubble.innerHTML = `<p>${offline
      ? '服务连不上，这段对话还没存到本机'
      : `消息没取到：${esc(err.message)}`}</p>`
    wrap.append(bubble)
    const card = document.createElement('div')
    card.className = 'err-card'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = offline ? '重试' : '重新加载'
    btn.addEventListener('click', () => {
      if (sessionId !== S.sessionId) return
      card.remove()
      wrap.remove()
      box.innerHTML = skeletonMessages(3)
      box.classList.add('is-loading')
      loadMessages(sessionId, { force: true })
    })
    card.append(btn)
    wrap.append(card)
    box.append(wrap)
  }
}

const ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15 6.5V5.4A1.4 1.4 0 0 0 13.6 4H5.4A1.4 1.4 0 0 0 4 5.4v8.2A1.4 1.4 0 0 0 5.4 15h1.1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_SPEAK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.4v13.2L7.2 14.5H4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M16 9.2a4 4 0 0 1 0 5.6M18.6 6.8a7.6 7.6 0 0 1 0 10.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_SPEAK_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.4v13.2L7.2 14.5H4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M16.5 9.5l5 5m0-5l-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_REGEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M19.6 4.6v4.2h-4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_UNDO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 5.6 4.6 9.4l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.6 9.4h9.6a4.7 4.7 0 0 1 0 9.4H9.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.5V4.4m0 0L8.3 8.1M12 4.4l3.7 3.7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.2 13.4v5.2a1.4 1.4 0 0 0 1.4 1.4h10.8a1.4 1.4 0 0 0 1.4-1.4v-5.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 6.6h14.8M9.4 6.6V4.9a1.2 1.2 0 0 1 1.2-1.2h2.8a1.2 1.2 0 0 1 1.2 1.2v1.7M6.6 6.6l.9 12.3a1.4 1.4 0 0 0 1.4 1.3h6.2a1.4 1.4 0 0 0 1.4-1.3l.9-12.3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10.4v9.2M7 19.6h8.9a2 2 0 0 0 2-1.6l1.3-6a2 2 0 0 0-2-2.4h-4.1l.7-3.4a1.9 1.9 0 0 0-3.6-1.1L7 10.4H4.4v9.2H7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 13.6V4.4M17 4.4H8.1a2 2 0 0 0-2 1.6l-1.3 6a2 2 0 0 0 2 2.4h4.1l-.7 3.4a1.9 1.9 0 0 0 3.6 1.1L17 13.6h2.6V4.4H17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
// 点踩要问一句"哪儿不对"：原因进服务端，作者才知道该修什么
const FEEDBACK_REASONS = ['不准确', '答非所问', '太啰嗦', '内容有问题']
// 举报是内容安全，跟"好不好用"分开问：原因直接进管理后台
const REPORT_REASONS = ['违法违规', '色情低俗', '虚假信息', '侵权', '其他']

/* 从搜索正文命中点进来的那条：滚到屏幕中间、闪一圈，然后把手放开。
   返回 true 表示已经定位，调用方不要再拉到底部。 */
/** §162：视口外的消息默认不参加排版，直接量 rect 会拿到估算高度。
    要按真实高度把某一条滚到中间，先整屏真的排一遍，量完再放开。 */
let realLayoutHolds = 0
function withRealLayout(fn) {
  const box = $('msgs')
  if (!box) return fn()
  realLayoutHolds += 1
  box.classList.add('is-measuring')
  void box.offsetHeight
  try { return fn() } finally {
    // 收回放到下一帧：同一帧里量完就撤，滚动还没落地时撤回会把人推一下；
    // 连着调两次也不打架，计数归零才撤
    requestAnimationFrame(() => {
      realLayoutHolds = Math.max(0, realLayoutHolds - 1)
      if (!realLayoutHolds && box.isConnected) box.classList.remove('is-measuring')
    })
  }
}

/** §162：选区色块和两端手柄是按 Range 逐行量的，选区期间不能有谁被跳过排版 */
/** §162：跳过排版的消息按 contain-intrinsic-size 估高，估得离谱滚动条就会一路变长。
    首屏还没滚时前几条就在视口里，取它们的中位数当这把尺子。 */
function estimateMsgHeight(box) {
  if (!box) return
  const band = box.getBoundingClientRect()
  // 只认此刻真正排在视口里的那几条：被跳过的报出来的是估高，拿它当尺子等于没量
  const nodes = [...box.children].filter((n) => {
    if (!n.classList || !n.classList.contains('msg')) return false
    const r = n.getBoundingClientRect()
    return r.height > 40 && r.bottom > band.top && r.top < band.bottom
  })
  const hs = nodes.map((n) => Math.round(n.getBoundingClientRect().height)).filter((h) => h > 40)
  if (!hs.length) return
  hs.sort((a, b) => a - b)
  const mid = hs[Math.floor(hs.length / 2)]
  box.style.setProperty('--msg-est', `${Math.max(96, Math.min(640, mid))}px`)
}

function markSelecting(on) {
  const box = $('msgs')
  if (box) box.classList.toggle('is-selecting', Boolean(on))
}

async function focusFromSearch(sessionId) {
  const f = S.focus
  if (!f || f.sessionId !== sessionId) return false
  S.focus = null
  const box = $('msgs')
  const sel = `[data-id="${f.id.replace(/["\\]/g, '')}"]`
  let node = box.querySelector(sel)
  // 一页装不下就往前翻，最多 5 页（150 条）：再深就该让用户自己滑了
  for (let i = 0; !node && i < 5 && S.older?.hasMore; i += 1) {
    await loadOlder()
    node = box.querySelector(sel)
  }
  if (!node) {
    // 翻不到就老实说一句，停在最上面，别假装定位成功
    olderTip('那条消息更早，往上滑继续翻', false)
    dropOlderTip(2200)
    return false
  }
  // §162：先让整屏真排一遍，再按真实高度把这条滚到中间
  const centerOnNode = () => {
    if (!node.isConnected) return
    const boxRect = box.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const top = nodeRect.top - boxRect.top + box.scrollTop
    box.scrollTop = Math.max(0, Math.round(top - box.clientHeight / 2 + nodeRect.height / 2))
  }
  withRealLayout(centerOnNode)
  // §167：为了找到这条，前面刚翻进来几页；它们从估高转真排还会再长一截，
  // 定位落地后再校两帧，否则命中的那条会被推离视口（实测漂 1563px）
  requestAnimationFrame(() => { centerOnNode(); requestAnimationFrame(centerOnNode) })
  node.classList.add('is-focus')
  setTimeout(() => node.classList.remove('is-focus'), 1800)
  return true
}

/* ══════════════════════════════ 会话内查找
   搜的是"这个对话里哪些消息提过这个词"。服务端 /api/chat/search 是全库检索，
   按 sessionId 过滤成本会话的命中，再拿 messageId 定位到具体那一条：
   已加载的直接滚过去，没加载的往上翻（跟搜索点进来的是同一套翻页容忍度）。 */
const FIND = { open: false, q: '', hits: [], index: -1, seq: 0, timer: 0 }

function updateFindCount(text) {
  $('find-count').textContent = text
}

function clearHitMarks() {
  for (const el of $('msgs').querySelectorAll('.msg.is-hit')) el.classList.remove('is-hit')
}

function openFind() {
  if (!S.sessionId) { toast('这个对话还没有消息'); return }
  FIND.open = true
  $('find-bar').hidden = false
  updateFindCount('')
  setTimeout(() => { try { $('find-input').focus() } catch { /* ignore */ } }, 30)
}

function closeFind() {
  FIND.open = false
  FIND.q = ''
  FIND.hits = []
  FIND.index = -1
  FIND.seq += 1
  clearTimeout(FIND.timer)
  $('find-bar').hidden = true
  $('find-input').value = ''
  updateFindCount('')
  $('find-prev').disabled = true
  $('find-next').disabled = true
  clearHitMarks()
  try { $('find-input').blur() } catch { /* ignore */ }
}

function scheduleFind(value) {
  const word = String(value || '').trim()
  clearTimeout(FIND.timer)
  const seq = ++FIND.seq
  // 一个字太容易满屏命中，反而看不出要找什么
  if (word.length < 2) {
    FIND.q = word
    FIND.hits = []
    FIND.index = -1
    updateFindCount('')
    $('find-prev').disabled = true
    $('find-next').disabled = true
    clearHitMarks()
    return
  }
  updateFindCount('查找中')
  FIND.timer = setTimeout(async () => {
    const sessionId = S.sessionId
    let hits = []
    try {
      const data = await api(`/api/chat/search?q=${encodeURIComponent(word)}&limit=50`)
      hits = (Array.isArray(data?.items) ? data.items : [])
        .filter((hit) => hit && hit.matchedIn === 'message' && hit.messageId && hit.sessionId === sessionId)
    } catch { hits = [] }
    // 晚到的结果不能覆盖新的输入，也不能落到已经换掉的会话里
    if (seq !== FIND.seq || sessionId !== S.sessionId) return
    FIND.q = word
    FIND.hits = hits
    FIND.index = -1
    $('find-prev').disabled = hits.length < 2
    $('find-next').disabled = hits.length < 1
    updateFindCount(hits.length ? `0/${hits.length}` : '没有')
    if (hits.length) void findStep(1)
  }, 280)
}

/** delta=1 下一个、-1 上一个；环形走，到最后一条再点回到第一条 */
async function findStep(delta) {
  if (!FIND.hits.length) return
  const total = FIND.hits.length
  FIND.index = (FIND.index + delta + total) % total
  const hit = FIND.hits[FIND.index]
  updateFindCount(`${FIND.index + 1}/${total}`)

  const box = $('msgs')
  const sel = `[data-id="${String(hit.messageId).replace(/["\\]/g, '')}"]`
  let node = box.querySelector(sel)
  for (let i = 0; !node && i < 5 && S.older?.hasMore; i += 1) {
    await loadOlder()
    // 翻页期间用户可能已经关掉或换了词
    if (!FIND.open || FIND.hits[FIND.index] !== hit) return
    node = box.querySelector(sel)
  }
  clearHitMarks()
  if (!node) {
    olderTip('这一条更早，往上滑继续翻', false)
    dropOlderTip(2200)
    return
  }
  node.classList.add('is-hit')
  // §162：先让整屏真排一遍，再按真实高度把这条滚到中间
  withRealLayout(() => {
    const boxRect = box.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const top = nodeRect.top - boxRect.top + box.scrollTop
    box.scrollTop = Math.max(0, Math.round(top - box.clientHeight / 2 + nodeRect.height / 2))
  })
}

/**
 * 朗读（TTS）：只保留一条在播，再点同一颗就停。没配语音合成模型时按钮隐藏。
 * 长回答按句切，边播边取下句 —— 服务端单次合成有 600 字上限，整段送进去只能读出开头。
 */
const TTS = { el: null, btn: null, seq: 0, ctrl: null, settle: null, owner: null, playing: false }

/** 语速：四档够用，别做成滑杆。存在本机，换条回答、重进 App 都还认这个档 */
const SPEECH_RATES = [0.8, 1, 1.2, 1.5]
const SPEECH = { rate: 1 }
try {
  const saved = Number(localStorage.getItem('eab.speech.rate'))
  if (SPEECH_RATES.some((r) => Math.abs(r - saved) < 0.001)) SPEECH.rate = saved
} catch { /* 存不进去就用 1 倍 */ }

function paintSpeechBar() {
  paintHeadSpeak()
  const bar = $('speech-bar')
  if (!bar) return
  bar.hidden = !TTS.playing
  for (const chip of bar.querySelectorAll('.speech-rate')) {
    const on = Math.abs(Number(chip.dataset.rate) - SPEECH.rate) < 0.001
    chip.classList.toggle('is-on', on)
    chip.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
}

/** 换档：正在念的这一句立刻换速，不用停掉重来 */
function setSpeechRate(rate) {
  const next = Number(rate)
  if (!SPEECH_RATES.some((r) => Math.abs(r - next) < 0.001)) return
  SPEECH.rate = next
  try { localStorage.setItem('eab.speech.rate', String(next)) } catch { /* ignore */ }
  if (TTS.el) {
    try {
      TTS.el.playbackRate = next
      TTS.el.preservesPitch = true
    } catch { /* 有的内核不给改，下一句会按新档播 */ }
  }
  paintSpeechBar()
}

function setupSpeechBar() {
  const bar = $('speech-bar')
  if (!bar) return
  bar.addEventListener('click', (ev) => {
    const chip = ev.target.closest?.('.speech-rate')
    if (chip) { setSpeechRate(chip.dataset.rate); return }
    if (ev.target.closest?.('#btn-speech-stop')) stopSpeech()
  })
  paintSpeechBar()
}

/** 断句：按中文句末标点切，切太碎的并回去，一句不超过 180 字 */
function splitSpeak(text) {
  const raw = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim()
  if (!raw) return []
  // 短回答不值得拆：一次请求更快，也少一次拼接
  if (raw.length <= 240) return [raw]
  const pieces = raw.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [raw]
  const out = []
  let buf = ''
  for (const piece of pieces) {
    const s = piece.trim()
    if (!s) continue
    if (buf && buf.length + s.length > 180) { out.push(buf); buf = '' }
    buf = buf ? `${buf}${s}` : s
  }
  if (buf) out.push(buf)
  // 尾巴只剩"好。"这种，别单独跑一趟合成，并回上一句
  if (out.length > 1 && out[out.length - 1].length < 12) out[out.length - 2] += out.pop()
  return out
}

function speechReady() {
  return Boolean(S.catalog?.speech?.available)
}

function resetSpeakBtn(btn) {
  if (!btn) return
  btn.classList.remove('is-on', 'is-busy')
  btn.innerHTML = `${ICON_SPEAK}朗读`
  btn.setAttribute('aria-label', '朗读这条回答')
  btn.disabled = false
}

function stopSpeech() {
  const btn = TTS.btn
  TTS.seq += 1
  if (TTS.ctrl) {
    try { TTS.ctrl.abort() } catch { /* ignore */ }
    TTS.ctrl = null
  }
  // 暂停不会触发 onended，等待中的那一步得自己放行，否则循环挂在这儿
  if (TTS.settle) {
    const settle = TTS.settle
    TTS.settle = null
    settle()
  }
  if (TTS.el) {
    try { TTS.el.pause() } catch { /* ignore */ }
    TTS.el = null
  }
  TTS.btn = null
  TTS.owner = null
  TTS.playing = false
  resetSpeakBtn(btn)
  paintSpeechBar()
}

/** 合成一句，返回可直接播的 data URL。seq 变了就作废这次结果 */
async function speechChunk(seq, text) {
  const ctrl = new AbortController()
  TTS.ctrl = ctrl
  const out = await api('/api/chat/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: ctrl.signal,
  })
  if (TTS.ctrl === ctrl) TTS.ctrl = null
  if (seq !== TTS.seq || ctrl.signal.aborted) throw new Error('cancelled')
  if (!out?.audio) throw new Error('语音合成没有返回音频')
  return out.audio
}

function playAudio(src, seq) {
  return new Promise((resolve, reject) => {
    const audio = new Audio(src)
    TTS.el = audio
    // 按当前档位播；换气口一致，句间不会突然变快
    audio.playbackRate = SPEECH.rate
    audio.preservesPitch = true
    const done = (err) => {
      TTS.settle = null
      if (TTS.el === audio) TTS.el = null
      if (err) reject(err)
      else resolve()
    }
    TTS.settle = () => done(null)
    audio.onended = () => done(null)
    audio.onerror = () => done(new Error('音频播放失败'))
    audio.play().catch((err) => done(err))
    if (seq !== TTS.seq) done(null)
  })
}

/** 朗读一条回答。btn 可以为空（从长按动作表发起时那条消息没有操作排），
    这时只认 owner 节点，按钮状态全靠动作表自己判断 */
async function speakText(btn, text, owner) {
  const body = sanitizeToolLeak(String(text || '')).trim()
  if (!body) { toast('这条没有可读的正文'); return }
  const node = owner || btn?.closest('.msg') || null
  const same = TTS.playing && TTS.owner && TTS.owner === node
  stopSpeech()
  if (same) return // 再点一次就是停
  const seq = TTS.seq
  const chunks = splitSpeak(body)
  if (!chunks.length) { toast('这条没有可读的正文'); return }
  btn?.classList.add('is-busy')
  if (btn) btn.disabled = true
  try {
    let src = await speechChunk(seq, chunks[0])
    if (seq !== TTS.seq) return
    TTS.btn = btn || null
    TTS.owner = node
    TTS.playing = true
    paintSpeechBar()
    if (btn) {
      btn.classList.remove('is-busy')
      btn.disabled = false
      btn.classList.add('is-on')
      btn.innerHTML = `${ICON_SPEAK_OFF}停止`
      btn.setAttribute('aria-label', '停止朗读')
    }
    for (let i = 0; i < chunks.length; i += 1) {
      // 下一句在这句播着的时候就去合成，句间不留空白；失败就当没有，不影响已经开播的
      const ahead = i + 1 < chunks.length ? speechChunk(seq, chunks[i + 1]).catch(() => null) : null
      await playAudio(src, seq)
      if (seq !== TTS.seq) return
      if (!ahead) break
      src = await ahead
      if (seq !== TTS.seq) return
      if (!src) { toast('下一句没合成出来，朗读中断'); break }
    }
  } catch (err) {
    if (seq === TTS.seq) toast(err?.message || '朗读失败')
  } finally {
    // 被别人接管（换了气泡或用户点了停）时按钮已经不归这次管，只把它还原成可点
    if (seq === TTS.seq) stopSpeech()
    else resetSpeakBtn(btn)
  }
}

/** 目录到得比气泡晚：拿到 speech.available 后把已有按钮一次性翻出来 */
function syncSpeakButtons() {
  const on = speechReady()
  for (const btn of $('msgs').querySelectorAll('.act-speak')) btn.hidden = !on
}

/** 分享一条回答：壳里有系统分享面板就走面板，没有就把正文复制走给用户手动粘 */
async function shareMessage(text) {
  const body = String(text || '').trim()
  if (!body) { toast('这条没有正文'); return }
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ text: body })
      return
    } catch (err) {
      // 用户自己取消不算失败，别再弹一句
      if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) return
    }
  }
  try {
    await navigator.clipboard.writeText(body)
    toast('已复制，去粘贴分享')
  } catch {
    toast('复制不了，长按选中试试')
  }
}

/** 一条回答的评价：up / down / 取消（null）。同一员工重复提交服务端只留最后一次 */
async function saveFeedback(wrap, rating, reason = '') {
  const id = wrap?.dataset.id || ''
  if (!id) { toast('这条还没落库'); return false }
  try {
    const data = await api(`/api/chat/messages/${encodeURIComponent(id)}/feedback`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rating, reason }),
    })
    wrap.dataset.fb = data?.feedback?.rating || ''
    paintFeedback(wrap)
    void patchMirrorMessage(S.sessionId, id, { feedback: { rating: data?.feedback?.rating || '' } })
    return true
  } catch (err) {
    toast(err?.message || '评价没提交上')
    return false
  }
}

/** 把 wrap 上的评价状态刷到两颗按钮上：选中的那颗换品牌色，另一颗回落 */
function paintFeedback(wrap) {
  if (!wrap) return
  const on = wrap.dataset.fb || ''
  for (const btn of wrap.querySelectorAll('.act-fb')) {
    btn.classList.toggle('is-on', btn.dataset.rating === on)
    btn.setAttribute('aria-pressed', btn.dataset.rating === on ? 'true' : 'false')
  }
}

/** 点踩要问一句"哪儿不对"：原因进服务端，写回答的人才知道该修什么 */
function openFeedbackReasons(wrap) {
  openSheet([
    ...FEEDBACK_REASONS.map((label) => ({
      label,
      onClick: () => { void saveFeedback(wrap, 'down', label) },
    })),
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

/** 举报一条 AI 回答：服务端只收 AI 侧，同一员工重复提交覆盖上一条 */
async function reportMessage(wrap, reason) {
  const id = wrap?.dataset.id || ''
  if (!id) { toast('这条还没落库'); return false }
  try {
    await api(`/api/chat/messages/${encodeURIComponent(id)}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    })
    wrap.dataset.reported = '1'
    toast('已上报')
    void patchMirrorMessage(S.sessionId, id, { reported: true })
    return true
  } catch (err) {
    toast(err?.message || '举报没提交上')
    return false
  }
}

function openReportReasons(wrap) {
  openSheet([
    ...REPORT_REASONS.map((label) => ({
      label,
      onClick: () => { void reportMessage(wrap, label) },
    })),
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

/* §144：消息下面不再挂操作排。复制、朗读、评价、分享这些全收进长按浮出的动作卡，
   一屏正文就是正文，不被一排灰按钮占地方。这两个入口留着当空实现，
   调用点（落库后补一排、重进会话补一排）不用一层层改。 */
function attachActions() { return null }
function attachLastActions() { return null }

/* ══════════════════════════════ 长按消息：动作卡
   消息下不挂任何按钮，动作全在长按浮出的那张卡里（见 §144）。 */

/** §162：被跳过排版的消息 innerText 读出空串，读正文前先让这一条真排一遍。
    只放行这一条，读完立刻收回，不为一句话把整屏都排了。 */
function readableText(el) {
  if (!el) return ''
  const quick = el.innerText
  if (quick && quick.trim()) return quick
  if (!el.classList || !el.classList.contains('msg')) return el.textContent || quick || ''
  el.classList.add('is-measured')
  void el.offsetHeight
  try { return el.innerText || el.textContent || '' } finally { el.classList.remove('is-measured') }
}

function messageTextOf(node) {
  const bubble = node?.querySelector('.bubble')
  return sanitizeToolLeak(readableText(bubble)).trim()
}

function isLastAnswer(node) {
  // 末尾可能挂着还没写字的流式气泡，跳过它找最后一条真有正文的回答
  const all = [...$('msgs').querySelectorAll('.msg.ai')]
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (messageTextOf(all[i])) return all[i] === node
  }
  return false
}

/** 这条回答对应的问题：往上找最近一条用户消息 */
function questionOf(node) {
  let prev = node?.previousElementSibling
  while (prev && !prev.classList.contains('user')) prev = prev.previousElementSibling
  return prev ? messageTextOf(prev) : ''
}

/** 服务端没有"重算这一条"的接口，所以这是真的再问一次：同一句话重新发一轮 */
function askAgain(node) {
  if (S.streaming) { toast('还在生成，先停一下'); return }
  if (V.rec || V.busy) { toast('语音还在处理，稍等'); return }
  if ((S.attachments || []).some((a) => a.uploading && !a.offline)) { toast('附件还在上传，稍等一下'); return }
  const ask = questionOf(node)
  if (!ask) { toast('找不到这一轮的问题'); return }
  sendTurn(ask)
}

/** 删一条 / 一轮 / 一条及之后：服务端回删掉哪些，本地照着拔节点，不整屏重拉 */
async function deleteMessage(node, mode) {
  const id = node?.dataset.id || ''
  if (!id) { toast('这条还没落库'); return false }
  if (S.streaming) { toast('还在生成，先停一下'); return }
  let data = null
  try {
    data = await api(`/api/chat/messages/${encodeURIComponent(id)}?mode=${mode}`, { method: 'DELETE' })
  } catch (err) {
    toast(err?.message || '没删掉')
    return false
  }
  const ids = new Set((Array.isArray(data?.deletedIds) ? data.deletedIds : [id]).map(String))
  const box = $('msgs')
  for (const el of [...box.querySelectorAll('.msg')]) {
    if (ids.has(String(el.dataset.id || ''))) el.remove()
  }
  repaintTimes()
  attachLastActions()
  updateChatEmpty()
  toast('已删除')
  return true
}

/** 删除要问清删到哪儿：后端三种模式对用户来说不是一回事 */
function openDeleteOptions(node) {
  const isUser = node.classList.contains('user')
  const items = [{
    label: isUser ? '只删这条提问' : '只删这条回答',
    danger: true,
    onClick: () => { void deleteMessage(node, 'message') },
  }]
  if (isUser) {
    items.push({
      label: '删这一轮（提问和回答）',
      danger: true,
      onClick: () => { void deleteMessage(node, 'turn') },
    })
  }
  items.push({
    label: '删这条及之后',
    danger: true,
    onClick: () => { void deleteMessage(node, 'after') },
  })
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items, { head: { title: '删除后不可恢复', icon: ICON_TRASH } })
}

/* ══════════════════════════════ §144 长按消息：贴着气泡浮出的动作卡
   豆包那套排法：顶上一行时间，第一排是复制 / 朗读 / 追问，中间是评价与常用动作，
   末尾「更多」把重新生成、举报、删除这些不常用的折起来。 */

/* 这几个图标只在这张卡里用：24 网格、1.8 描边，跟正文那套一致 */
const ICON_FOLLOW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.4a7.2 7.2 0 0 1-10.6 6.4L5 19.2l1.3-3.6A7.2 7.2 0 1 1 20 11.4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9.6 11.6h4.6m-2-2 2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_SELECT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.4 4.6h9.2M7.4 19.4h9.2M4.6 7.4v9.2M19.4 7.4v9.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M11.2 9.4v5.2m0-2.6h2.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_DOC_NEW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.4 4.4H7.4a1.8 1.8 0 0 0-1.8 1.8v11.6a1.8 1.8 0 0 0 1.8 1.8h8.8a1.8 1.8 0 0 0 1.8-1.8V8.8z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M13.4 4.4v4.4h4.6M9 14.4h6M9 17.2h4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_CHAT_NEW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 10.8a7 7 0 0 1-10.3 6.2L5.4 18.4l1.3-3.6a7 7 0 1 1 12.7-4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M11.8 8.2v4.4M9.6 10.4h4.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
const ICON_BOOKMARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.8h10v14.4l-5-3.4-5 3.4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
const ICON_CHEVRON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7.5 10 4.5 4.5L16.5 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'

let mmenuOpenedAt = 0
/** 长按落在哪一点：动作卡按它决定往上还是往下摆，绝不压住手指 */
let MMENU_AT = null

function closeMessageMenu() {
  const mask = $('mmenu-mask')
  if (mask && !mask.hidden) mask.hidden = true
}

/** 卡顶上那行「今天 13:10」：跟着这条消息走，浮在哪儿都说清是"哪一条" */
function menuWhen(node) {
  const ts = Number(node?.dataset.ts) || 0
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = d.toDateString() === now.toDateString() ? '今天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  return `${day} ${hm}`
}

/** 收藏列表里那一行的时间：只到分，年月太占地方 */
function menuStamp(ts) {
  const d = new Date(Number(ts) || Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function messageSnippet(text, max = 32) {
  const first = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || ''
  return first.length > max ? `${first.slice(0, max)}…` : first
}

/** 写剪贴板：HTTPS 走 Clipboard API，局域网 http 或无焦点时退回隐藏 textarea + execCommand */
async function writeClipboard(text) {
  const str = String(text == null ? '' : text)
  if (!str) return false
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(str); return true } catch {}
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = str
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0'
    document.body.append(ta)
    ta.select()
    ta.setSelectionRange(0, str.length)
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch { return false }
}

async function copyMessageText(text, okText = '已复制') {
  toast((await writeClipboard(text)) ? okText : '复制不了，长按选中试试')
}

/** 追问：把这条结论当引用放进输入框，接着往下问 */
function followUpMessage(node) {
  const snip = messageSnippet(messageTextOf(node))
  if (!snip) { toast('这一条没有可引用的字'); return }
  // §150：长按卡和浮条走同一条路——都落到输入框上方的引用条
  quoteSet(snip)
}

/** 选取文字：和双击选句同一套自绘选中，只是范围是整条。
    §151 起不再放开系统选字——那套在 WebView 里会弹自己的菜单，
    和这里的浮条抢位置，也躲不掉"已选中，长按可复制"这种说明性文案。 */
function selectMessageText(node) {
  const bubble = node?.querySelector('.bubble')
  if (!bubble) return false
  const map = textMapOf(bubble)
  const start = map.text.search(/\S/)
  if (start < 0) return false
  const end = map.text.replace(/\s+$/, '').length
  const speak = $('msel-speak')
  if (speak) speak.hidden = !speechReady()
  const follow = $('msel-follow')
  if (follow) follow.hidden = !node.classList.contains('ai')
  MSEL.on = true
  markSelecting(true)
  MSEL.owner = node
  MSEL.map = map
  MSEL.start = start
  MSEL.end = end
  MSEL.at = Date.now()
  const rects = paintSelection()
  if (!rects.length) { closeSelection(); return false }
  return true
}

/* ══════════════════════ §149 双击选句 + 引用追问
 * 气泡本身不放开系统选字（长按要留给动作卡），所以选中态自己画：
 * 双击落到某一句上 → 用 Range 量出那几行的矩形 → 盖一层色块 → 浮一条动作。
 * 全程不碰消息 DOM，流式重画、正文重排都不会把选中搞乱。
 */
const SEL_BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dt, dd'
const SEL_STOP = /[。！？!?；;\n]/
const MSEL = { on: false, text: '', owner: null, at: 0, map: null, start: 0, end: 0, drag: '', rects: [], scrollTop: 0 }
/** 消息区最近一次滚动的时间：手指刚把惯性按停的那一下不算长按、也不算点空白 */
let MSG_SCROLL_AT = 0
const SCROLL_QUIET = 150

function caretPointAt(x, y) {
  if (typeof document.caretRangeFromPoint === 'function') {
    const range = document.caretRangeFromPoint(x, y)
    if (range?.startContainer) return { node: range.startContainer, offset: range.startOffset }
  }
  if (typeof document.caretPositionFromPoint === 'function') {
    const pos = document.caretPositionFromPoint(x, y)
    if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset }
  }
  return null
}

/** 把一块正文的文本节点摊平：算出「整段字」和每个节点在这段字里的起点，
    句子边界按字符算完再映射回 DOM，跨 <strong>/<a> 也不会断。 */
function textMapOf(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null)
  const nodes = []
  let text = ''
  let n = walker.nextNode()
  while (n) {
    if (n.nodeValue) {
      nodes.push({ node: n, start: text.length })
      text += n.nodeValue
    }
    n = walker.nextNode()
  }
  return { nodes, text }
}

function pointAtOffset(map, offset) {
  for (const entry of map.nodes) {
    if (offset <= entry.start + entry.node.nodeValue.length) {
      return { node: entry.node, offset: Math.max(0, offset - entry.start) }
    }
  }
  const last = map.nodes[map.nodes.length - 1]
  return last ? { node: last.node, offset: last.node.nodeValue.length } : null
}

/** 双击那一点所在的句子；点空、点到标点就退化成整段。
    §150：返回的是「气泡整段字里的首尾偏移」，不是现成的 Range —— 拖手柄要在这个坐标系上改范围。 */
function sentenceSpanAt(x, y, msg) {
  const bubble = msg?.querySelector('.bubble')
  if (!bubble) return null
  const map = textMapOf(bubble)
  if (!map.text.trim()) return null
  const caret = caretPointAt(x, y)
  const entry = caret?.node?.nodeType === 3 ? map.nodes.find((it) => it.node === caret.node) : null
  if (!entry) return { map, start: 0, end: map.text.length }

  // 句子先在「这一块」里算，块用段落的文本节点区间表示
  const block = caret.node.parentElement?.closest(SEL_BLOCK)
  let bStart = entry.start
  let bEnd = entry.start + caret.node.nodeValue.length
  if (block && bubble.contains(block)) {
    for (const it of map.nodes) {
      if (!block.contains(it.node)) continue
      bStart = Math.min(bStart, it.start)
      bEnd = Math.max(bEnd, it.start + it.node.nodeValue.length)
    }
  }
  const caretAt = entry.start + Math.min(caret.offset, caret.node.nodeValue.length)
  let s = caretAt
  let e = caretAt
  while (s > bStart && !SEL_STOP.test(map.text[s - 1])) s -= 1
  while (e < bEnd && !SEL_STOP.test(map.text[e])) e += 1
  if (e < bEnd) e += 1
  while (s < e && /\s/.test(map.text[s])) s += 1
  while (e > s && /\s/.test(map.text[e - 1])) e -= 1
  // 只捞到两三个字（点到标点、点到数字）就把整块选上，别给一个读不出意思的动作条
  if (e - s < 4) {
    s = bStart
    e = bEnd
    while (s < e && /\s/.test(map.text[s])) s += 1
    while (e > s && /\s/.test(map.text[e - 1])) e -= 1
  }
  return { map, start: s, end: e }
}

/** 选中态就是一层色块：矩形来自 Range 自己的排版结果，行内折行也跟着分几块。
    §151：也接受外面传进来的矩形数组——滚动时按位移平移，不必重新量 Range。 */
function paintSelRects(input) {
  const layer = $('msel-layer')
  if (!layer) return []
  if (!Array.isArray(input)) return []
  const rects = input.filter((r) => r.width > 1 && r.height > 1)
  layer.replaceChildren()
  for (const r of rects) {
    const d = document.createElement('div')
    d.className = 'sel-rect'
    d.style.left = `${r.left}px`
    d.style.top = `${r.top}px`
    d.style.width = `${r.width}px`
    d.style.height = `${r.height}px`
    layer.append(d)
  }
  layer.hidden = rects.length === 0
  return rects
}

/** 只按矩形画：色块 + 手柄 + 浮条。拖动、滚动都走这里 */
function paintFromRects(rects) {
  const live = paintSelRects(rects)
  if (!live.length) return []
  paintSelHandles(live)
  placeSelBar(live)
  MSEL.rects = live
  return live
}

/** 按当前 start/end 重画：先从 Range 量矩形，再统一画 */
function paintSelection() {
  const { map, start, end } = MSEL
  if (!map) return []
  const from = pointAtOffset(map, start)
  const to = pointAtOffset(map, end)
  if (!from || !to) return []
  const range = document.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  const rects = paintFromRects([...range.getClientRects()])
  if (!rects.length) return []
  MSEL.text = map.text.slice(start, end).trim()
  // 记下这一刻的滚动位置：后面滚动时按差值平移色块
  MSEL.scrollTop = $('msgs')?.scrollTop || 0
  return rects
}

/** 两端各一个手柄：左端接首行行首，右端接末行行尾（豆包那两个点的位置） */
function paintSelHandles(rects) {
  const layer = $('msel-layer')
  if (!layer || !rects.length) return
  // 两端都得能抓：那一头滚到栏外面时把手柄夹回带内，别画成压进标题栏里的一个错位点
  const band = selBand(0)
  const top = band.ceil + 10
  const bottom = band.floor - 10
  const first = rects[0]
  const last = rects[rects.length - 1]
  for (const [edge, r, x] of [['start', first, first.left], ['end', last, last.right]]) {
    const y = Math.max(top, Math.min(r.bottom, bottom))
    const h = document.createElement('div')
    h.className = 'sel-handle'
    h.dataset.edge = edge
    h.style.left = `${Math.round(x)}px`
    h.style.top = `${Math.round(y)}px`
    layer.append(h)
  }
}

/** 标题栏下沿到输入框上沿这一段，是选中态和浮条唯一能待的地方；pad 是给浮条留的呼吸位 */
function selBand(pad = 8) {
  const head = document.querySelector('#screen-chat .bar-chat')
  const dock = document.querySelector('#screen-chat .composer')
  return {
    ceil: (head ? head.getBoundingClientRect().bottom : 0) + pad,
    floor: (dock ? dock.getBoundingClientRect().top : window.innerHeight) - pad,
  }
}

/** 拖到哪儿算哪儿：取那一点的光标偏移，夹在另一端之内（至少留一个字） */
function dragSelTo(x, y) {
  if (!MSEL.drag || !MSEL.map) return
  // 手指压在行下缘，往上抬一点才是想指的那一行
  const caret = caretPointAt(x, y - 10) || caretPointAt(x, y)
  if (!caret || caret.node?.nodeType !== 3) return
  const entry = MSEL.map.nodes.find((it) => it.node === caret.node)
  if (!entry) return
  const at = entry.start + Math.min(caret.offset, caret.node.nodeValue.length)
  if (MSEL.drag === 'start') MSEL.start = Math.max(0, Math.min(at, MSEL.end - 1))
  else MSEL.end = Math.min(MSEL.map.text.length, Math.max(at, MSEL.start + 1))
  paintSelection()
}

function placeSelBar(rects) {
  const bar = $('msel-bar')
  if (!bar || !rects.length) return
  bar.hidden = false
  const br = bar.getBoundingClientRect()
  const pad = 8
  const vw = window.innerWidth
  const left = Math.min(...rects.map((r) => r.left))
  const right = Math.max(...rects.map((r) => r.right))
  const top = Math.min(...rects.map((r) => r.top))
  const bottom = Math.max(...rects.map((r) => r.bottom))
  // 头顶的标题栏和脚下的输入区都是「不许压」的地盘：浮条只会落在中间那条缝里
  const { ceil, floor } = selBand()
  let x = (left + right) / 2 - br.width / 2
  x = Math.max(pad, Math.min(x, vw - pad - br.width))
  // 先往选区上方放；顶上不够就翻到下方，两处都挤不下才贴着栏边
  let yy = top - br.height - 8
  if (yy < ceil) yy = bottom + 8
  if (yy + br.height > floor) yy = Math.max(ceil, Math.min(top - br.height - 8, floor - br.height))
  bar.style.left = `${Math.round(x)}px`
  bar.style.top = `${Math.round(yy)}px`
}

function selectSentenceAt(x, y, msg) {
  if (!(msg instanceof Element)) return
  const span = sentenceSpanAt(x, y, msg)
  if (!span || span.end <= span.start) return
  // 朗读要有语音通道，追问只对回答；用户自己那条只剩复制
  const speak = $('msel-speak')
  if (speak) speak.hidden = !speechReady()
  const follow = $('msel-follow')
  if (follow) follow.hidden = !msg.classList.contains('ai')
  MSEL.on = true
  markSelecting(true)
  MSEL.owner = msg
  MSEL.map = span.map
  MSEL.start = span.start
  MSEL.end = span.end
  MSEL.at = Date.now()
  if (!paintSelection().length) {
    closeSelection()
  }
}

function closeSelection() {
  if (!MSEL.on) return
  MSEL.on = false
  markSelecting(false)
  MSEL.text = ''
  MSEL.owner = null
  MSEL.map = null
  MSEL.drag = ''
  MSEL.rects = []
  const layer = $('msel-layer')
  if (layer) {
    layer.hidden = true
    layer.replaceChildren()
  }
  const bar = $('msel-bar')
  if (bar) bar.hidden = true
}

/* 引用一段话再问：输入框上方那一条，和豆包同一个位置 */
let QUOTE = ''

function quoteSet(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  QUOTE = flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
  paintQuote()
  if (QUOTE) $('input')?.focus()
}

function quoteClear() {
  QUOTE = ''
  paintQuote()
}

function paintQuote() {
  const bar = $('quote-bar')
  if (!bar) return
  bar.hidden = !QUOTE
  const t = $('quote-text')
  if (t) t.textContent = QUOTE
  syncSend()
}

function quoteAsk(kind) {
  if (!QUOTE) return
  const ask = kind === 'expand' ? '详细展开。' : '解释一下。'
  composerWrite(`> ${QUOTE}\n\n${ask}`)
  quoteClear()
  sendNow()
}

function setupSelection() {
  const layer = $('msel-layer')
  const bar = $('msel-bar')
  if (!layer || !bar) return
  $('msel-copy')?.addEventListener('click', () => {
    const text = MSEL.text
    closeSelection()
    if (text) void copyMessageText(text)
  })
  $('msel-speak')?.addEventListener('click', () => {
    const text = MSEL.text
    const owner = MSEL.owner
    closeSelection()
    if (text) void speakText(null, text, owner)
  })
  $('msel-follow')?.addEventListener('click', () => {
    const text = MSEL.text
    closeSelection()
    if (text) quoteSet(text)
  })
  // §151：滚动时色块跟着文字走，不再一滚就全没。
  // 矩形是 fixed 坐标，按 scrollTop 的差值平移就够，不用重新量 Range；整段滚出可见区才收起。
  let selScrollTick = 0
  $('msgs')?.addEventListener('scroll', () => {
    if (!MSEL.on || MSEL.drag) return
    if (selScrollTick) return
    selScrollTick = requestAnimationFrame(() => {
      selScrollTick = 0
      if (!MSEL.on || MSEL.drag) return
      const box = $('msgs')
      const delta = (box?.scrollTop || 0) - (MSEL.scrollTop || 0)
      if (!delta) return
      // DOMRect 的字段在原型上是 getter，展开成 {...r} 会变成空对象，这里逐个抄
      const rects = MSEL.rects.map((r) => ({
        left: r.left,
        top: r.top - delta,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom - delta,
      }))
      MSEL.scrollTop = box?.scrollTop || 0
      // 判活按栏边本身算，不带浮条那 8px 呼吸位：色块只要还有一截在两条栏之间就继续画
      const { ceil, floor } = selBand(0)
      const alive = rects.some((r) => r.bottom > ceil + 4 && r.top < floor - 4)
      if (!alive) { closeSelection(); return }
      paintFromRects(rects)
    })
  }, { passive: true })
  window.addEventListener('resize', () => { if (MSEL.on) closeSelection() })

  // 拖手柄改范围：按住哪端就动哪端，松手把浮条重新摆一次
  layer.addEventListener('pointerdown', (e) => {
    const h = e.target instanceof Element ? e.target.closest('.sel-handle') : null
    if (!h || !MSEL.on) return
    e.preventDefault()
    MSEL.drag = h.dataset.edge || ''
    MSEL.at = Date.now()
    const bar = $('msel-bar')
    if (bar) bar.hidden = true
    const move = (ev) => dragSelTo(ev.clientX, ev.clientY)
    const up = () => {
      MSEL.drag = ''
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (MSEL.on && MSEL.rects?.length) placeSelBar(MSEL.rects)
    }
    window.addEventListener('pointermove', move, { passive: true })
    window.addEventListener('pointerup', up)
  })

  document.addEventListener('click', (e) => {
    if (!MSEL.on) return
    // 双击那一下抬手后浏览器还会补一次 click：落在刚浮起来的条上就会被自己收掉
    if (Date.now() - (MSEL.at || 0) < 400) return
    // 按停惯性滚动的那一下也会补一次 click，不是想收掉选中
    if (Date.now() - MSG_SCROLL_AT < SCROLL_QUIET) return
    if (e.target instanceof Element && e.target.closest('#msel-bar, #msel-layer')) return
    closeSelection()
  }, true)

  $('btn-quote-clear')?.addEventListener('click', () => quoteClear())
  $('btn-quote-explain')?.addEventListener('click', () => quoteAsk('explain'))
  $('btn-quote-expand')?.addEventListener('click', () => quoteAsk('expand'))
}

/* 收藏存在本机：服务端没有这条接口，也就不假装同步 */
const SAVED_KEY = 'eab.m.saved'
const SAVED_MAX = 50

function savedAll() {
  try {
    const v = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]')
    return Array.isArray(v) ? v.filter((x) => x && x.id) : []
  } catch { return [] }
}

function savedWrite(list) {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(0, SAVED_MAX))) } catch { /* 隐私模式忽略 */ }
}

function savedHas(id) { return Boolean(id) && savedAll().some((x) => x.id === id) }

function savedToggle(node, text) {
  const id = node?.dataset.id || ''
  if (!id) { toast('这条还没落库'); return false }
  const list = savedAll()
  const i = list.findIndex((x) => x.id === id)
  if (i >= 0) { list.splice(i, 1); savedWrite(list); savedRefresh(); toast('已取消收藏'); return false }
  list.unshift({ id, sid: S.sessionId || '', text: String(text || '').slice(0, 4000), at: Date.now() })
  savedWrite(list)
  savedRefresh()
  toast('已收藏')
  return true
}

/* 收藏整页看：底部表只摊得开七八条，存到后面自己也记不清是哪句 */
function savedRefresh() {
  if (document.querySelector('[data-screen="saved"]:not([hidden])')) renderSavedPage()
}

function savedSessionTitle(sid) {
  if (!sid) return ''
  const hit = (S.sessions || []).find((x) => x.id === sid)
  return hit?.title || ''
}

/** 副行只放"从哪来 · 什么时候"，字数不跟内容跑，列表才好扫 */
function savedMeta(item) {
  return [savedSessionTitle(item.sid), menuStamp(item.at)].filter(Boolean).join(' · ')
}

function openSavedPage() {
  renderSavedPage()
  showScreen('saved')
}

function renderSavedPage() {
  const list = savedAll()
  const box = $('saved-list')
  if (!box) return
  box.innerHTML = ''
  $('btn-saved-clear').hidden = !list.length
  $('saved-empty').hidden = list.length > 0
  if (!list.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const item of list) {
    const row = document.createElement('div')
    row.className = 'arch-row'
    row.dataset.id = item.id
    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'arch-main'
    const t = document.createElement('span')
    t.className = 'saved-text'
    // 列表只留开头两行；整条正文在浮层里能看、复制里是全的
    t.textContent = messageSnippet(item.text, 96) || '（空）'
    const m = document.createElement('span')
    m.className = 'arch-meta'
    m.textContent = savedMeta(item)
    main.append(t, m)
    main.addEventListener('click', () => openSavedItem(item))
    row.append(main)
    wrap.append(row)
  }
}

function openSavedItem(item) {
  const rows = [{
    label: '复制',
    desc: messageSnippet(item.text, 18),
    onClick: () => void copyMessageText(item.text, '已复制收藏内容'),
  }]
  // 原文那条会话已经删了就没有回退目标，干脆不出这一项
  if (item.sid) rows.push({ label: '回到原对话', onClick: () => void openChat(item.sid, savedSessionTitle(item.sid)) })
  rows.push({
    label: '删除',
    danger: true,
    onClick: () => { savedWrite(savedAll().filter((x) => x.id !== item.id)); renderSavedPage(); toast('已移除') },
  })
  rows.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(rows, { head: { icon: ICON_BOOKMARK, title: messageSnippet(item.text, 24) || '收藏' } })
}

/** 清空不可撤销，走一次确认；页头的桶只在有内容时露面 */
function clearSaved() {
  const n = savedAll().length
  if (!n) return
  openSheet([
    { label: `清空 ${n} 条收藏`, danger: true, onClick: () => { savedWrite([]); renderSavedPage(); toast('已清空') } },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

/** 创建文档：整条回答写成 .md 存进云空间，之后在「云空间」里翻得到 */
async function messageToDoc(node) {
  const text = messageTextOf(node)
  if (!text.trim()) { toast('这一条没有正文'); return }
  const d = new Date(Number(node?.dataset.ts) || Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const title = messageSnippet(text, 18) || '对话摘录'
  const when = menuWhen(node)
  const body = `# ${title}\n\n${when ? `> 摘自对话 ${when}\n\n` : ''}${text}\n`
  const relPath = `${CHAT_ATTACH_DIR}${stamp}-${safeName(title)}.md`
  let base64 = ''
  try {
    const dataUrl = await blobToDataUrl(new Blob([body], { type: 'text/markdown' }))
    base64 = String(dataUrl).split(',')[1] || ''
  } catch { base64 = '' }
  if (!base64) { toast('文档没生成出来'); return }
  try {
    await api('/api/workspace/files', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: relPath, contentBase64: base64, mime: 'text/markdown' }),
    })
    toast('已存进云空间')
  } catch (err) {
    toast(err?.message || '没存上')
  }
}

/** 在新对话中继续：新开一轮，把这条结论带过去当引子 */
function continueInNewChat(node) {
  const snip = messageSnippet(messageTextOf(node))
  if (!snip) return
  openChat(null, '', {})
  const quote = `> ${snip}\n\n`
  composerWrite(quote, quote.length)
  $('input').focus()
}

function mmenuDivider() {
  const d = document.createElement('div')
  d.className = 'mmenu-div'
  return d
}

function mmenuTile(key, label, icon, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'mmenu-tile'
  b.dataset.act = key
  const ico = document.createElement('span')
  ico.className = 'mmenu-ico'
  ico.innerHTML = icon
  const t = document.createElement('span')
  t.className = 'mmenu-tile-t'
  t.textContent = label
  b.append(ico, t)
  b.addEventListener('click', () => { closeMessageMenu(); onClick?.() })
  return b
}

function mmenuRow(key, label, icon, onClick, opts = {}) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'mmenu-row' + (opts.danger ? ' danger' : '') + (opts.on ? ' is-on' : '')
  b.dataset.act = key
  if (opts.on !== undefined) b.setAttribute('aria-pressed', opts.on ? 'true' : 'false')
  const ico = document.createElement('span')
  ico.className = 'mmenu-ico'
  ico.innerHTML = icon
  const t = document.createElement('span')
  t.className = 'mmenu-row-t'
  t.textContent = label
  b.append(ico, t)
  if (opts.chevron) {
    const c = document.createElement('span')
    c.className = 'mmenu-chev'
    c.innerHTML = ICON_CHEVRON_DOWN
    b.append(c)
  }
  b.addEventListener('click', () => {
    if (opts.keepOpen) { onClick?.(); return }
    closeMessageMenu()
    onClick?.()
  })
  return b
}

/**
 * 动作卡贴着「按下去的那一点」摆，而不是贴着整条气泡：
 * 按点在上半屏就往下摆，在下半屏就往上摆；两侧都放不下才夹进标题栏与输入框之间。
 * 这样长消息也离手指不远，卡也不会盖住手指按住的地方。
 */
function placeMessageMenu(node, at) {
  const menu = $('mmenu')
  if (!menu || !node) return
  if (at) MMENU_AT = at
  const pt = MMENU_AT
  const r = node.getBoundingClientRect()
  const m = 12
  const gap = 12
  const vw = window.innerWidth
  const { ceil, floor } = selBand(0)
  const top0 = ceil + 4
  const bottom0 = floor - 4
  const w = menu.offsetWidth
  menu.style.maxHeight = `${Math.max(120, bottom0 - top0)}px`
  const h = Math.min(menu.offsetHeight, Math.max(120, bottom0 - top0))
  // 没有按点（展开「更多」重算、或非手势入口）就退回按气泡中线判方向
  const y = pt ? pt.y : (r.top + r.bottom) / 2
  const below = y + gap
  const above = y - gap - h
  const fitBelow = below + h <= bottom0
  const fitAbove = above >= top0
  const roomBelow = bottom0 - below
  const roomAbove = y - gap - top0
  const preferBelow = y < (top0 + bottom0) / 2
  let top
  let hh = h
  if (preferBelow && fitBelow) top = below
  else if (!preferBelow && fitAbove) top = above
  else if (fitAbove) top = above
  else if (fitBelow) top = below
  else {
    // 两边都塞不下整张卡：宁可把卡缩短（卡内容自己滚），也不让它盖住手指按住的那一点
    const down = roomBelow >= roomAbove
    hh = Math.max(160, down ? roomBelow : roomAbove)
    menu.style.maxHeight = `${Math.round(hh)}px`
    top = down ? below : y - gap - hh
  }
  if (top < top0) top = top0
  if (top + hh > bottom0) top = Math.max(top0, bottom0 - hh)
  // 左右跟着按点居中，夹在两侧 12 的边里
  let left = pt ? pt.x - w / 2 : r.left
  if (left + w > vw - m) left = vw - m - w
  if (left < m) left = m
  menu.style.top = `${Math.round(top)}px`
  menu.style.left = `${Math.round(left)}px`
}

function openMessageActions(node, at) {
  if (!(node instanceof Element)) return
  const text = messageTextOf(node)
  if (!text.trim()) return
  const isAi = node.classList.contains('ai')
  // 还没送到服务端的那条：能撤回、能重发，动作跟着它的状态走
  const pend = node.dataset.pending || ''
  const cid = node.dataset.cid || ''
  const menu = $('mmenu')
  if (!menu) return
  menu.innerHTML = ''

  const when = menuWhen(node)
  if (when) {
    const meta = document.createElement('p')
    meta.className = 'mmenu-meta'
    meta.textContent = when
    menu.append(meta)
  }

  // 第一排：主操作，图标在上、字在下
  const tiles = [['copy', '复制', ICON_COPY, () => void copyMessageText(text)]]
  if (pend) tiles.push(['withdraw', '撤回', ICON_UNDO, () => void withdrawPending(S.sessionId, cid)])
  if (pend === 'fail') tiles.push(['retry', '重发', ICON_REGEN, () => void retryPending(S.sessionId, cid)])
  // 附件原件没了：只有重发是发不出去的，得先让人把文件补上
  if (pend && cid && node.querySelector('.attach-miss')) {
    tiles.push(['repick', '重选', ICON_MENU_PICK, () => void repickPendingAttach(S.sessionId, cid, node)])
  }
  if (isAi && speechReady()) {
    const on = TTS.playing && TTS.owner === node
    tiles.push(['speak', on ? '停止' : '朗读', ICON_SPEAK, () => {
      if (on) stopSpeech()
      else void speakText(null, text, node)
    }])
  }
  if (isAi) tiles.push(['follow', '追问', ICON_FOLLOW, () => followUpMessage(node)])
  const grid = document.createElement('div')
  grid.className = 'mmenu-grid'
  grid.style.setProperty('--n', String(tiles.length))
  for (const [key, label, icon, onClick] of tiles) grid.append(mmenuTile(key, label, icon, onClick))
  menu.append(grid)

  // 喜欢 / 不喜欢：同一件事的正反两面，单独一组
  if (isAi) {
    menu.append(mmenuDivider())
    const fb = node.dataset.fb || ''
    menu.append(mmenuRow('like', '喜欢', ICON_UP, () => void saveFeedback(node, fb === 'up' ? null : 'up'), { on: fb === 'up' }))
    menu.append(mmenuRow('dislike', '不喜欢', ICON_DOWN, () => {
      if (fb === 'down') void saveFeedback(node, null)
      else openFeedbackReasons(node)
    }, { on: fb === 'down' }))
  }

  // 常用动作
  menu.append(mmenuDivider())
  menu.append(mmenuRow('select', '选取文字', ICON_SELECT, () => selectMessageText(node)))
  menu.append(mmenuRow('doc', '创建文档', ICON_DOC_NEW, () => void messageToDoc(node)))
  menu.append(mmenuRow('newchat', '在新对话中继续', ICON_CHAT_NEW, () => continueInNewChat(node)))
  menu.append(mmenuRow('share', '分享', ICON_SHARE, () => void shareMessage(text)))
  const saved = savedHas(node.dataset.id)
  menu.append(mmenuRow('save', saved ? '取消收藏' : '收藏', ICON_BOOKMARK, () => savedToggle(node, text), { on: saved }))

  // 更多：不常用的折起来，卡不至于一屏高
  menu.append(mmenuDivider())
  const extra = document.createElement('div')
  extra.className = 'mmenu-extra'
  extra.hidden = true
  if (isAi && isLastAnswer(node)) extra.append(mmenuRow('regen', '重新生成', ICON_REGEN, () => askAgain(node)))
  if (!isAi) {
    extra.append(mmenuRow('edit', '重新编辑', ICON_MENU_RENAME, () => {
      // 待发的这条走"收回来再改"：队列里那条得先撤掉，不然改完发出去会多一条
      if (pend) { void editPending(S.sessionId, cid, node); return }
      composerWrite(text, text.length)
      $('input').focus()
    }))
  }
  if (isAi) {
    extra.append(mmenuRow('report', node.dataset.reported === '1' ? '改举报原因' : '举报', ICON_MENU_TASK, () => openReportReasons(node)))
  }
  // 待发的这条在服务端没有 id：删除就等于撤回，别再给一个删不掉的入口
  if (!pend) extra.append(mmenuRow('del', '删除', ICON_TRASH, () => openDeleteOptions(node), { danger: true }))
  const more = mmenuRow('more', '更多', ICON_MENU_MORE, () => {
    extra.hidden = !extra.hidden
    more.classList.toggle('is-open', !extra.hidden)
    // 展开后卡变高：还按原来那一点重算一次，不然会顶到屏幕外
    placeMessageMenu(node)
  }, { chevron: true, keepOpen: true })
  menu.append(more, extra)

  $('mmenu-mask').hidden = false
  mmenuOpenedAt = Date.now()
  placeMessageMenu(node, at)
}
function setupLongPress() {
  const box = $('msgs')
  if (!box) return
  // 这些地方长按有自己的用途：代码要选字、图要长按看原图、按钮就是按钮。
  // 图表不拦 —— 图本身没有长按行为，按在图上也要能出动作表
const SKIP = 'pre, code, .tbl, .attach-strip, .mmenu, a, img'
  // §149：按住到出卡的时间。原来 460ms，按下去像没反应，现在 300ms（豆包这一档）
  const PRESS_MS = 300
  const TAP_GAP = 280
  let timer = 0
  let at = null
  let target = null
  let targetId = ''
  let fired = false
  let lastTap = null
  const drop = () => {
    if (timer) clearTimeout(timer)
    timer = 0
    at = null
  }
  // 惯性还在走的时候手指按下去，本意是「停住」，不是要长按；刚停下这一小段也不认。
  // 只认手指带起来的滚动：程序里补一条消息顺手滚到底，不该让下一次长按失灵
  let touchSeenAt = 0
  box.addEventListener('scroll', () => {
    if (Date.now() - touchSeenAt < 800) MSG_SCROLL_AT = Date.now()
    if (timer) drop()
  }, { passive: true })
  box.addEventListener('touchstart', (e) => {
    touchSeenAt = Date.now()
    if (e.touches.length !== 1) return
    const t = e.touches[0]
    const el = e.target instanceof Element ? e.target.closest('.msg') : null
    if (!el || !t) return
    if (e.target.closest(SKIP)) return
    // 双击选句：同一条、间隔够短、位置几乎没动。命中就不再做长按
    const now = Date.now()
    const dbl = lastTap && now - lastTap.t <= TAP_GAP && lastTap.el === el
      && Math.abs(t.clientX - lastTap.x) <= 26 && Math.abs(t.clientY - lastTap.y) <= 26
    // 刚滚过的那一下：两下快点还是选句，但按住不动只是把列表按停，不武装长按
    const quiet = now - MSG_SCROLL_AT < SCROLL_QUIET
    lastTap = { t: now, x: t.clientX, y: t.clientY, el }
    if (dbl) {
      lastTap = null
      drop()
      selectSentenceAt(t.clientX, t.clientY, el)
      return
    }
    if (MSEL.on) closeSelection()
    // 刚滚过：这一按只是把列表按停，不往下走长按
    if (quiet) return

    drop()
    target = el
    targetId = el.dataset.id || ''
    at = { x: t.clientX, y: t.clientY }
    fired = false
    timer = setTimeout(() => {
      timer = 0
      if (!at || !target) return
      // 按住这几百毫秒里流式回答可能把这条重画了：按 id 重新找，别对着已经拔掉的节点说话
      const node = (targetId && $('msgs').querySelector(`.msg[data-id="${targetId}"]`))
        || (target.isConnected ? target : null)
      if (!node) return
      fired = true
      // 系统那套选中反正也选不成（气泡关了 user-select），顺手清掉残留
      try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
      openMessageActions(node, at ? { x: at.x, y: at.y } : null)
    }, PRESS_MS)
  }, { passive: true })
  // 手指一动就不是长按：要么在滚，要么在右滑返回
  box.addEventListener('touchmove', (e) => {
    if (!timer || !at) return
    const t = e.touches[0]
    if (!t) return
    if (Math.abs(t.clientX - at.x) > 10 || Math.abs(t.clientY - at.y) > 10) drop()
  }, { passive: true })
  box.addEventListener('touchend', () => { touchSeenAt = Date.now(); drop() }, { passive: true })
  box.addEventListener('touchcancel', () => { touchSeenAt = Date.now(); drop() }, { passive: true })
  // 长按抬手后浏览器还要补一次 click：这下来不及落在原来那一点上，卡已经浮在那儿了，
  // 会顺手点掉卡里的一个动作。挂在 document 捕获段上吞掉，范围比 #msgs 大一圈。
  document.addEventListener('click', (e) => {
    if (!fired) return
    fired = false
    e.preventDefault()
    e.stopPropagation()
  }, true)
}

/* 消息之间的时间：隔了五分钟以上才打一行，今天只给时:分，往前给日期。
   豆包就是这么打的：分不清"哪句是刚才说的"比少一行字更难受。 */
const TIME_GAP = 5 * 60 * 1000

function timeSepLabel(ts) {
  const t = Number(ts) || 0
  if (!t) return ''
  const d = new Date(t)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const today = new Date()
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate()
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
}

function timeSepNode(ts) {
  const label = timeSepLabel(ts)
  if (!label) return null
  const el = document.createElement('div')
  el.className = 'time-sep'
  el.textContent = label
  return el
}

/** 删过消息后重排时间行：原来挂在被删那条上面的时间不再成立，按现在的顺序重打 */
function repaintTimes() {
  const box = $('msgs')
  if (!box) return
  for (const el of box.querySelectorAll('.time-sep')) el.remove()
  let prevTs = 0
  for (const node of [...box.children]) {
    if (!node.classList.contains('msg')) continue
    const ts = Number(node.dataset.ts) || 0
    if (ts && (!prevTs || ts - prevTs > TIME_GAP)) {
      const sep = timeSepNode(ts)
      if (sep) box.insertBefore(sep, node)
    }
    if (ts) prevTs = ts
  }
}

function addMessage(role, text, opts = {}) {
  const wrap = document.createElement('div')
  wrap.className = `msg ${role}`
  if (opts.id) wrap.dataset.id = opts.id
  // 历史里已经评过的：进会话就该看见那颗是亮的，不用再点一次
  if (opts.feedback) wrap.dataset.fb = String(opts.feedback)
  // 已经举报过的：动作表里那一项换成"改举报原因"，别让人以为没报上
  if (opts.reported) wrap.dataset.reported = '1'
  // 时间挂在节点上：翻更早那一页时要拿它判断"要不要再补一行时间"
  if (opts.ts) wrap.dataset.ts = String(opts.ts)

  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.innerHTML = formatText(text)
  enhanceContent(bubble)

  const attachments = Array.isArray(opts.attachments) ? opts.attachments.filter(Boolean) : []
  if (attachments.length) {
    const block = buildAttachBlock(attachments)
    bubble.insertBefore(block, bubble.firstChild)
    if (!text) bubble.classList.add('is-media')
  }

  // 时序思维链在气泡上方：先看它做了什么，再看结论
  const proc = role === 'ai' && Array.isArray(opts.timeline) && opts.timeline.length
    ? buildProc(opts.timeline, { open: Boolean(opts.open), running: Boolean(opts.running) })
    : null
  if (proc) wrap.append(proc)

  wrap.append(bubble)

  if (role === 'ai') {
    const meta = document.createElement('div')
    meta.className = 'msg-meta'
    meta.hidden = !opts.meta
    meta.textContent = opts.meta || ''
    wrap.append(meta)
  } else if (opts.pending) {
    // §204 还在队列里的那条：气泡下面一行小字，别让人以为已经发出去了
    const meta = document.createElement('div')
    meta.className = 'msg-meta'
    meta.textContent = opts.pending === 'fail' ? '发送失败' : '待发送'
    wrap.append(meta)
    wrap.dataset.pending = opts.pending
    if (opts.cid) wrap.dataset.cid = opts.cid
  }
  if (role === 'ai' && text && !opts.prepend && !opts.detach) attachActions(wrap, text)
  if (opts.detach) return wrap
  const box = $('msgs')
  if (opts.prepend) box.insertBefore(wrap, box.firstElementChild)
  else {
    // 接在后面的新消息：跟最后一条隔得久，就先打一行时间
    const nodes = box.querySelectorAll('.msg')
    const last = nodes[nodes.length - 1]
    const prevTs = Number(last?.dataset.ts) || 0
    if (opts.ts && (!prevTs || opts.ts - prevTs > TIME_GAP)) {
      const sep = timeSepNode(opts.ts)
      if (sep) box.append(sep)
    }
    box.append(wrap)
  }
  if (!opts.prepend) {
    // §150：只有"刚来的一条"才做进场动画，整屏历史不做（见 app.css .msg.is-new）
    if (!opts.detach && !opts.quiet) {
      wrap.classList.add('is-new')
      wrap.addEventListener('animationend', () => wrap.classList.remove('is-new'), { once: true })
    }
    updateChatEmpty()
    scrollBottom()
    syncToBottom()
  }
  return wrap
}

/** §231 这一屏是不是正贴着底：跟着长 / 不跟着长，全看改之前这一下 */
function atBottom(px = 160) {
  const box = $('msgs')
  if (!box) return false
  return box.scrollHeight - box.scrollTop - box.clientHeight < px
}

function scrollBottom(force) {
  const box = $('msgs')
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160
  if (!force && !near) return
  box.scrollTop = box.scrollHeight
  // §166 把 #msgs 的 overflow-anchor 关了，底部这段从估高变真排是一批一批发生的，
  // 浏览器不会再替我们把视图带着走。这里追到收敛为止：高度不再长、或连追 4 帧
  // 没变化、或撞到 40 帧上限就收手。用户一碰屏幕立即放弃——位置归他自己。
  // §231 不按「差多少」设门槛：一条长回复从 140px 估高摊成两三千像素，一帧就能差出一千多，
  // 原来 gap < 900 的条件会让它第 4 帧（约 64ms）就认输，落地停在用户那句话上、回复底部在屏幕外。
  // 现在只认「连着几帧贴底没变化」，预算放到 120 帧，仍然一碰屏幕就撒手。
  let frames = 0
  let quiet = 0
  let touched = false
  let mine = box.scrollTop
  const onTouch = () => { touched = true }
  box.addEventListener('pointerdown', onTouch, { once: true, passive: true })
  const follow = () => {
    if (touched || frames >= 120 || quiet >= 6) return
    // 别人动过滚动条（定位到命中消息、点回到底部、手指滑走）就不追了：
    // 追底只负责把"自己刚贴的那一下"补齐，不负责跟别人抢位置（§167 搜索定位被拽回底部 1563px）
    if (Math.abs(box.scrollTop - mine) > 1) return
    frames += 1
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight
    if (gap > 2) {
      box.scrollTop = box.scrollHeight
      mine = box.scrollTop
      quiet = 0
    } else quiet += 1
    requestAnimationFrame(follow)
  }
  requestAnimationFrame(follow)
}

/* ── 回到最新：上滑离开底部就浮出来，点一下平滑回底 ────────────────
   流式回答时如果人正往上翻旧消息，就不再硬拽回底 —— 位置由他自己掌握，
   未读的内容靠这颗键去追。 */
let toBottomLock = 0

function syncToBottom() {
  const box = $('msgs')
  const btn = $('to-bottom')
  if (!box || !btn) return
  if (toBottomLock) return
  const gap = box.scrollHeight - box.scrollTop - box.clientHeight
  const show = gap > 240 && box.children.length > 0
  if (btn.hidden !== !show) btn.hidden = !show
}

function jumpToLatest() {
  const box = $('msgs')
  const btn = $('to-bottom')
  if (!box) return
  // 平滑滚动途中每帧都会触发 scroll，先按住判定，别让它闪一下又出现
  toBottomLock = Date.now() + 520
  if (btn) btn.hidden = true
  try { box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' }) } catch { box.scrollTop = box.scrollHeight }
  // 平滑滚动收尾时高度还可能变（动作行、图片、代码块晚一拍渲染），
  // 收尾这一秒里贴着底再补几次，差得远说明人在别处，就不动
  let ticks = 0
  const settle = setInterval(() => {
    ticks += 1
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight
    if (gap > 0 && gap < 60) box.scrollTop = box.scrollHeight
    if (ticks >= 8) {
      clearInterval(settle)
      toBottomLock = 0
      syncToBottom()
    }
  }, 120)
}

/* ══════════════════════════════ 往上翻：更早的消息
   一页 30 条，翻到顶再往前要。提示做成浮在顶部的胶囊，不占流高，
   否则「插入提示 → 插入消息」两步都会把视口顶一下。 */

let olderTipTimer = 0

/**
 * 改 DOM 时保住用户正看着的那条：改动前后量同一条消息相对视口的 top，差多少补多少。
 * 不用 scrollHeight 差值——插入的节点按估高占位、真排后还会长，浏览器 anchoring 又会补一次，
 * 两边一起补就是每页漂一截（实测 35px）。
 */
function pinAnchor(box) {
  const boxTop = box.getBoundingClientRect().top
  for (const node of box.querySelectorAll('.msg')) {
    if (node.getBoundingClientRect().bottom >= boxTop) {
      return { node, top: node.getBoundingClientRect().top }
    }
  }
  return null
}

function pinRestore(box, pin) {
  if (!box || !pin) return
  const shift = pin.node.getBoundingClientRect().top - pin.top
  // 1px 内不动手：亚像素级反复修正会让滚动条自己抖
  if (Math.abs(shift) >= 1) box.scrollTop = Math.max(0, box.scrollTop + shift)
}

/** 同一时刻只跟一条锚点：新的校正顶掉旧的，否则两套 settle 各推各的会越推越远（实测过冲 337px） */
let activePin = null

function settlePin() {
  const job = activePin
  if (!job) return
  pinRestore(job.box, job.pin)
  job.frames += 1
  // 插入的节点是 content-visibility:auto：落地这一帧还按估高占位，真排之后高度才定，
  // 所以往后最多再跟 2 帧。`#msgs` 上已关掉 overflow-anchor，补多少就是多少，不会被浏览器叠加。
  if (job.frames < 2 && job.pin.node.isConnected) requestAnimationFrame(settlePin)
  else {
    activePin = null
    // 只在这一页插入的那几帧关掉原生 anchoring，收尾就还回去：
    // 跳转定位、删消息、图片晚一拍撑高这些场景，还得靠浏览器自己兜。
    job.box.style.overflowAnchor = job.prevAnchor
  }
}

function keepViewAnchor(box, mutate, seen) {
  if (typeof mutate !== 'function') return
  if (!box) { mutate(); return }
  // seen 是"用户按下那一刻"量到的锚点：请求在路上时页面自己可能又落了一版，
  // 等响应回来再量，钉住的就是新的那一版，回来一补等于把那次跳动写成了结果。
  const pin = seen || pinAnchor(box)
  // 一屏里没有任何消息（刚打开、或者全在视口之外）：没有可保的锚点，照常改
  if (!pin) {
    const back = box.style.overflowAnchor
    box.style.overflowAnchor = 'none'
    mutate()
    box.style.overflowAnchor = back
    return
  }
  const prevAnchor = box.style.overflowAnchor
  box.style.overflowAnchor = 'none'
  mutate()
  pinRestore(box, pin)
  const takeover = !activePin
  activePin = { box, pin, frames: 0, prevAnchor }
  // 翻上来的消息已强制真排，高度当场就是真的，一帧复核足够
  if (takeover) requestAnimationFrame(settlePin)
}

function olderTip(text, spinning) {
  const box = $('msgs')
  let tip = box.querySelector('.older-tip')
  if (!tip) {
    tip = document.createElement('div')
    tip.className = 'older-tip'
    box.prepend(tip)
  }
  tip.innerHTML = `${spinning ? '<span class="sp"></span>' : ''}<span>${esc(text)}</span>`
  // 常驻、只切透明度：它在流里占的那 28px 从头到尾不变，
  // 于是「加载提示出现/消失」不再是位移源（之前每页要补两次它）
  tip.classList.add('is-on')
  return tip
}

function dropOlderTip(delay) {
  clearTimeout(olderTipTimer)
  const box = $('msgs')
  const tip = box.querySelector('.older-tip')
  if (!tip) return
  // 提示常驻不移除，只淡出：它一直在流里占同样高的位，撤下时不产生任何位移
  const apply = () => tip.classList.remove('is-on')
  if (!delay) apply()
  else olderTipTimer = setTimeout(apply, delay)
}

async function loadOlder() {
  const o = S.older
  if (!o || !o.hasMore || o.loading || o.sessionId !== S.sessionId) return
  const box = $('msgs')
  if (!box.firstElementChild) return
  o.loading = true
  olderTip('正在加载更早的消息', true)
  // 提示已经进流（常驻、高度不变），此刻的锚点就是用户眼里的锚点
  const seen = pinAnchor(box)
  try {
    const data = await api(
      `/api/chat/sessions/${encodeURIComponent(o.sessionId)}/messages?limit=30&before=${encodeURIComponent(o.nextBefore)}`,
    )
    const rows = Array.isArray(data?.messages) ? data.messages : []
    // §298 翻这一页的工夫可能已经切走了：屏上、游标都不再是这条会话，这一页不能往别人的会话里插
    if (S.older !== o || o.sessionId !== S.sessionId) return
    // 先全部生成好，再统一插到原来的第一条之前，顺序不会倒
    let anchor = box.querySelector('.msg')
    const anchorTs = Number(anchor?.dataset.ts) || 0
    // 它头顶那行时间属于它：插入点要落在时间行之前。
    // 只取 .msg 的话，插进去的消息会把旧页首消息推走、时间行留在原地，
    // 每翻一页就遗落一行，连翻三页列表最前面就堆四行时间（§167 实测）。
    if (anchor && anchor.previousElementSibling?.classList.contains('time-sep')) {
      anchor = anchor.previousElementSibling
    }
    let added = 0
    let prevTs = 0
    keepViewAnchor(box, () => {
    for (const row of rows) {
      const ts = Date.parse(row.createdAt || '') || 0
      const node = rowToNode(row, { detach: true })
      if (!node) continue
      // 这一页是新翻出来的、用户马上要看：强制真排（CSS .is-measured）。
      // 否则它先按 --msg-est 占位，真排后高度变，锚点就得一路追着补。
      node.classList.add('is-measured')
      // 这一页自己内部隔得久的地方，各补一行时间
      if (ts && (!prevTs || ts - prevTs > TIME_GAP)) {
        const sep = timeSepNode(ts)
        if (sep) { if (anchor) box.insertBefore(sep, anchor); else box.append(sep) }
      }
      if (anchor) box.insertBefore(node, anchor)
      else box.append(node)
      if (ts) prevTs = ts
      added += 1
    }
    // 新翻回来的一页与原来第一条之间，也按同一把尺子补一行
    if (anchor && prevTs && anchorTs && anchorTs - prevTs > TIME_GAP) {
      const sep = timeSepNode(anchorTs)
      if (sep) box.insertBefore(sep, anchor)
    }
    }, seen)
    o.hasMore = Boolean(data?.hasMore) && added > 0
    o.nextBefore = data?.nextBefore || null
    // §301 这一页是用户真翻上来看的：并进本机那份（只追加、不覆盖手上那页），
    // 断网再翻还能看见；没翻到的地方照旧不存
    if (rows.length) {
      void (async () => {
        try {
          const cached = (await mirrorMessages(o.sessionId)) || []
          const got = new Set(rows.map((r) => r && r.id))
          await mirrorSaveMessages(o.sessionId, rows.concat(cached.filter((r) => r && !got.has(r.id))))
        } catch { /* 存不下就算了，不能挡阅读 */ }
      })()
    }
    if (o.hasMore) dropOlderTip(0)
    else {
      olderTip('没有更早的消息了', false)
      dropOlderTip(1600)
    }
  } catch (err) {
    // §298 这一页回来时已经换了会话：连提示都不许挂到别人的屏上
    if (S.older === o && o.sessionId === S.sessionId) {
      olderTip(`更早的消息没取到：${err.message}`, false)
      dropOlderTip(2400)
    }
  } finally {
    o.loading = false
  }
}

/* ══════════════════════════════ 顶部收纳与键盘 */

function setCompact(on) {
  document.body.classList.toggle('is-compact', Boolean(on))
}

/** 内容往下滚就把副标题收掉，把一行高度还给列表；回到顶部再展开 */
function setupScrollCompaction() {
  $('spage-body').addEventListener('scroll', (e) => {
    setCompact(e.target.scrollTop > 6)
  }, { passive: true })

  // §150：滚动里每来一个 scroll 事件就量一次高度，等于逼着重排。
  // 一帧最多处理一次，滑动时主线程就空出来了。
  let scrollTick = 0
  $('msgs').addEventListener('scroll', (e) => {
    /* §173：横向偏移一律归零。CSS 已经把这条轴关掉了，这里兜住"关掉之前就已经
       偏出去"和"浏览器自己滚"的两种情况——放在节流之前，滑一下就立刻扶正。 */
    if (e.target.scrollLeft) e.target.scrollLeft = 0
    if (scrollTick) return
    const el = e.target

    scrollTick = requestAnimationFrame(() => {
      scrollTick = 0
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      setCompact(el.scrollTop > 6 && !atBottom)
      syncToBottom()
      // 滑到顶还接着往上拖，就去取更早的一页
      if (el.scrollTop < 72) loadOlder()
    })
  }, { passive: true })
}

/**
 * 可见区域只有两个来源，谁是准的就用谁：
 *
 * 1. 壳内（安卓）：原生把状态栏高度、导航栏高度、键盘高度按 CSS px 推过来（eabApplyInsets）。
 *    Android 15 强制边到边，env(safe-area-inset-*) 在 WebView 里恒为 0，
 *    而给 WebView 设 padding 也不会改变页面的视口高度（.app 还按整屏排版，
 *    底部输入区照样落在键盘后面），所以必须由原生把数字告诉页面。
 * 2. 浏览器里：没有原生，退化成 visualViewport 自己算。
 *
 * 页面这边只做一件事：把 .app 的高度压到"真正看得见的那块"，
 * 输入区是 flex 尾部，自然被顶到键盘上方。
 */
let INSETS = { top: 0, ime: 0, bottom: 0 }
/** 键盘收起时的窗口高度：用来识别"系统已经把窗口压小了"，那种机型不能再减一次 ime */
let BASE_H = 0

/** §232 消息区被键盘或输入区挤矮一截时，本来贴着底的人要跟到底。
    门槛按"这次矮了多少"放宽：矮 320 就把门槛放到 480，否则原来正贴底的人也会被算成"翻上去了"。 */
function keepBottomAfterResize(delta = 0) {
  if (S.view !== 'chat') return
  const box = $('msgs')
  if (!box) return
  const gap = box.scrollHeight - box.scrollTop - box.clientHeight
  if (gap < 160 + Math.max(0, delta)) scrollBottom(true)
}

function applyInsets(next) {
  const raw = next && typeof next === 'object' ? next : {}
  const toPx = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0)
  const before = INSETS.ime
  // §232 就在这儿量：下面一改 --app-h，可见高度立刻矮一截，等改完再量，
  // 差值里混着"窗口缩了多少"，原来贴着底的人会被判成"已经往上翻了"，
  // 于是键盘一起来正文卡在原地、被输入区切掉半行——真机上就是这么露出来的。
  const nearBefore = (() => {
    const box = $('msgs')
    return box ? box.scrollHeight - box.scrollTop - box.clientHeight < 160 : true
  })()
  INSETS = { top: toPx(raw.top), ime: toPx(raw.ime), bottom: toPx(raw.bottom) }

  const root = document.documentElement
  const ih = Math.round(window.innerHeight)
  if (INSETS.ime === 0 && ih > 0) BASE_H = ih
  // 有的机型/ROM 是"窗口真的变矮"（adjustResize 生效），有的只是弹个键盘盖上来。
  // 前者不能再扣 ime，否则输入区会浮到半空。
  const resized = BASE_H > 0 && ih < BASE_H - 40
  const visible = resized ? ih : Math.max(160, ih - INSETS.ime)
  // 键盘一起，导航栏就被盖住了：这时底部安全区让位给键盘，不能再叠一次
  const bottomGap = INSETS.ime > 0 ? 0 : INSETS.bottom

  root.style.setProperty('--safe-t', `${INSETS.top}px`)
  root.style.setProperty('--safe-b', `${bottomGap}px`)
  root.style.setProperty('--app-h', `${visible}px`)
  document.body.classList.toggle('is-keyboard', INSETS.ime > 0)

  if (S.view === 'chat') {
    // 只有人本来就贴着底部时才跟着键盘走；正在往上翻旧消息就别把他拽回底
    if (!nearBefore) return
    if (INSETS.ime > before) scrollBottom(true)
    else if (INSETS.ime < before) setTimeout(() => scrollBottom(true), 80)
  }
}
window.eabApplyInsets = applyInsets

function setupViewport() {
  // 壳内先同步问一次：页面加载可能晚于第一次 insets 回调，不能只等推送
  try {
    const raw = window.eabNative?.insets?.()
    if (raw) applyInsets(typeof raw === 'string' ? JSON.parse(raw) : raw)
  } catch { /* 浏览器里没有这个桥 */ }

  // 浏览器兜底：没有原生推送时用 visualViewport 兜住
  const apply = () => {
    if (inShell()) return
    const vv = window.visualViewport
    const h = Math.round(vv ? vv.height : window.innerHeight)
    if (h > 0) document.documentElement.style.setProperty('--app-h', `${h}px`)
    if (vv && S.view === 'chat' && window.innerHeight - vv.height > 80) scrollBottom(true)
  }
  apply()
  window.addEventListener('resize', apply)
  window.visualViewport?.addEventListener('resize', apply)
  window.visualViewport?.addEventListener('scroll', apply)
}

/* ══════════════════════════════ 对话页抽屉（毛玻璃）

   对齐豆包手机版：
   · 边缘右滑跟手拉出，抽屉右侧大圆角，主界面透上来被磨砂压暗；
   · 抽屉上左推可推回，松手按"位移 + 速度"判定开合；
   · 竖向滑动一律让给列表滚动，不抢手势。
   注意：这条手势以前是"左滑返回列表"，现在归抽屉；返回走左上箭头与系统返回键。 */

const drawerApi = { open: null, close: null, isOpen: () => false, refresh: null }

/* 抽屉里的五项，按豆包的分法：干活的三项 + 更多。
   主对话/我的仍然不放：主对话点标题就回，我的底部用户卡能进。 */
const DRAWER_NAV = [
  { key: 'new', label: '新对话', icon: 'M12 5v14M5 12h14' },
  { key: 'work', label: '新工作任务', icon: 'M5.5 4.5h13v15h-13zM8.5 9h7M8.5 12.5h7M8.5 16h4' },
  { key: 'schedules', label: '定时任务', icon: 'M12 4.4a7.6 7.6 0 1 0 0 15.2 7.6 7.6 0 0 0 0-15.2M12 8.4V12l2.7 1.7' },
  { key: 'plugins', label: '插件·技能', icon: 'M12 3.8 20 8l-8 4.2L4 8zM4 12l8 4.2 8-4.2M4 16l8 4.2 8-4.2' },
  { key: 'more', label: '更多', icon: 'M6 12h.01M12 12h.01M18 12h.01', tail: true },
]

function setupDrawer() {
  const layer = $('drawer-layer')
  const drawer = $('drawer')
  const mask = $('drawer-mask')
  const nav = $('drawer-nav')
  const btns = [$('btn-list-drawer'), $('btn-me-drawer'), $('btn-chat-drawer')].filter(Boolean)

  let opened = false
  let dragging = false
  let decided = false
  let mode = ''
  let sx = 0
  let sy = 0
  let sw = 300
  let lastP = 0
  let lastX = 0
  let lastT = 0
  let vx = 0
  let lastDx = 0
  let hideTimer = 0

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
  // 和 CSS 里的 min(78vw, 322px) 保持一致，手势折算才跟手
  const drawerWidth = () => Math.round(Math.min(window.innerWidth * 0.78, 322)) || 300

  function paint(p, animate) {
    lastP = p
    /* 进度同时交给 CSS：页面按 --dp 被推走，抽屉滑到哪页面就退到哪 */
    document.documentElement.style.setProperty('--dp', p.toFixed(3))
    document.body.classList.toggle('drawer-pull', p > 0.002)
    document.body.classList.toggle('drawer-anim', Boolean(animate))
    /* §226：抽屉自己不位移，命名的两个量交给 CSS ——
       --dp 是进度（页面推走多少），--dw 是抽屉宽（推走的像素上限）。
       打开状态下才让遮罩接管点击：拖动过程中不接，免得把页面自己的手势吃掉。 */
    document.documentElement.style.setProperty('--dw', drawerWidth() + 'px')
    mask.style.transition = animate ? '' : 'none'
    mask.style.pointerEvents = p > 0.98 ? 'auto' : 'none'
    drawer.style.pointerEvents = p > 0.02 ? 'auto' : 'none'
  }

  function syncBody(open) {
    opened = open
    document.body.classList.toggle('drawer-open', open)
    for (const b of btns) b.setAttribute('aria-expanded', open ? 'true' : 'false')
  }

  function openDrawer(animate = true) {
    clearTimeout(hideTimer)
    const wasHidden = layer.hidden
    layer.hidden = false
    // 每次拉开抽屉都回到默认收起：展开态只在这一次抽屉里有效，不留到下一次
    if (secOpen) {
      secOpen = false
      renderDrawerNav()
    }
    renderDrawerList()
    syncBody(true)
    if (wasHidden) {
      paint(0, false)
      // 先落一帧 0，再放开过渡，否则浏览器会把 0→1 合成一次跳变
      void drawer.offsetWidth
    }
    requestAnimationFrame(() => paint(1, animate))
  }

  function settleClose() {
    syncBody(false)
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (opened) return
      layer.hidden = true
      // 归位之后把这两颗类摘掉：transform/transition 一直挂着会白占一层合成
      document.body.classList.remove('drawer-pull')
      document.body.classList.remove('drawer-anim')
    }, 380)
  }

  function closeDrawer(animate = true) {
    if (!opened && layer.hidden) return
    paint(0, animate)
    settleClose()
  }

  function renderDrawerList() {
    const box = $('drawer-list')
    const sec = $('drawer-sec')
    let items = S.sessions.slice(0, 12)
    const loading = S.sessionsLoading && items.length === 0
    // 「最近」在拉数据时先铺三行同尺寸骨架：空一块比慢半秒更难受
    sec.hidden = !loading && !items.length
    box.innerHTML = loading ? skeletonDrawerRows(3) : ''

    const person = getPerson() || {}
    const name = String(person.name || person.nickname || '当前成员')
    $('drawer-me-name').textContent = name
    void paintAvatar($('drawer-avatar'), name)

    if (loading) return
    if (!items.length) {
      const p = document.createElement('p')
      p.className = 'drawer-empty'
      p.textContent = '还没有对话'
      box.append(p)
    }
    for (const s of items) {
      const b = document.createElement('button')
      b.type = 'button'
      const work = isWorkSession(s)
      b.className = 'drawer-row' + (work ? ' is-work' : '') + (s.id === S.sessionId ? ' is-on' : '')
      b.dataset.sid = s.id
      const ico = document.createElement('span')
      ico.className = 'drawer-row-ico' + (work ? ' is-work' : '')
      ico.innerHTML = sessionGlyph(work)
      const t = document.createElement('span')
      t.className = 'drawer-row-t'
      t.textContent = s.title || '未命名对话'
      b.append(ico, t)
      // 这一条在等你点确认（工具审批挂起）：行尾换成徽标，转圈让位——
      // 「要不要我继续」比「还在跑」更要紧，两种标记同时挂会让行尾糊成一点
      const needMe = String(s.workTask?.status || '') === 'waiting_approval'
      if (needMe) {
        const wait = document.createElement('span')
        wait.className = 'drawer-row-wait'
        wait.textContent = '待确认'
        b.append(wait)
      } else if (sessionLive(s)) {
        const spin = document.createElement('span')
        spin.className = 'drawer-row-spin'
        spin.setAttribute('aria-label', '正在回复')
        spin.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="40 14"/></svg>'
        b.append(spin)
      }
      b.addEventListener('click', () => {
        closeDrawer(false)
        openChat(s.id, s.title)
      })
      // 抽屉里那一行也能长按：动作表跟「全部对话」完全同一张
      bindLongPress(b, () => sessionMenu(s))
      box.append(b)
    }
  }

  /* 二级项挂在「收起/更多」这一行下面：豆包抽屉就是这个分法，
     默认收起只留干活的那几项；展开只在当次抽屉里有效，合上就复位。 */
  const DRAWER_SECOND = [
    { key: 'projects', label: '项目', icon: 'M4.6 7.4h4.9l1.6 1.9h8.3v9.3H4.6z' },
    { key: 'archived', label: '已归档', icon: 'M4.6 7.4h14.8v3.1H4.6zM6.3 10.5v8.7h11.4v-8.7M9.6 14h4.8' },
    { key: 'shares', label: '分享记录', icon: 'M12 16.4V4.4M8.4 8 12 4.4l3.6 3.6M5.4 14v4.6h13.2V14' },
    { key: 'space', label: '资料库', icon: 'M6.4 4.6h7.6l3.6 3.6v11.2H6.4zM13.6 4.8v3.6h3.6' },
  ]
  let secOpen = false

  function drawerItem(item) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'drawer-item'
    b.dataset.key = item.key
    const tail = item.tail
      ? `<svg class="drawer-item-tail" viewBox="0 0 24 24" aria-hidden="true"><path d="${item.tail === 'up' ? 'M6.5 14.5 12 9l5.5 5.5' : 'M9.5 6l6 6-6 6'}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`
      : ''
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${item.icon}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${item.label}</span>${tail}`
    b.addEventListener('click', () => onDrawerItem(item))
    return b
  }

  function onDrawerItem(item) {
    if (item.key === 'toggle') {
      secOpen = !secOpen
      renderDrawerNav()
      return
    }
    closeDrawer(false)
    if (item.key === 'new') {
      openChat(null)
    } else if (item.key === 'work') {
      openChat(null)
      composerWrite('帮我跑一个任务：')
      requestAnimationFrame(() => $('input').focus({ preventScroll: true }))
    } else if (item.key === 'schedules') {
      void openSchedules()
    } else if (item.key === 'plugins') {
      void openPlugins()
    } else if (item.key === 'projects') {
      void openProjects()
    } else if (item.key === 'archived') {
      void openArchived()
    } else if (item.key === 'shares') {
      void openShares()
    } else if (item.key === 'space') {
      void openSpace()
    }
  }

  function renderDrawerNav() {
    nav.innerHTML = ''
    for (const item of DRAWER_NAV) {
      if (item.key === 'more') continue
      nav.append(drawerItem(item))
    }
    nav.append(drawerItem({
      key: 'toggle',
      label: secOpen ? '收起' : '更多',
      icon: 'M6 12h.01M12 12h.01M18 12h.01',
      tail: secOpen ? 'up' : true,
    }))
    if (secOpen) for (const item of DRAWER_SECOND) nav.append(drawerItem(item))
  }
  renderDrawerNav()

  $('drawer-me').addEventListener('click', () => {
    closeDrawer(false)
    go('me')
  })
  /* 放大镜就地开搜索：展开输入框、光标到位，输入一个字下面那份就跟着变 */
  /* §240：放大镜开整页搜索（豆包那样），抽屉自己不再就地过滤 */
  $('drawer-search').addEventListener('click', () => openSearchPage('', 'drawer'))
  mask.addEventListener('click', () => closeDrawer())
  for (const b of btns) b.addEventListener('click', () => (opened ? closeDrawer() : openDrawer()))
  // 「最近」右边那一格：进全部对话（搜索、多选、置顶都在那一页）
  $('drawer-all').addEventListener('click', () => { closeDrawer(false); openSessionList() })

  /* 起手前先排掉「这个位置本来就是横向滚动的」：代码块、宽表、横向 tab 条
     自己会滚，右滑不该被抽屉抢走。往上找祖先，命中任何一层可横滚就放弃。 */
  /* §275：胶囊行 / 引导胶囊 / 附件缩略图是天生横滑条，手指在这儿左右拖是要看后面的内容。
     但它们只写了 overflow-x，浏览器会把 overflow-y 一起算成 auto，旧判据「纵向也是 auto = 页面主滚动区」
     于是把它们误判成主滚动区放过 —— 拖胶囊的瞬间抽屉就跟着拉出来了。这里两条都改：
     ① 这三条横条点名，命中就不起手；② 「主滚动区」改成「真的纵向滚得动」才算。 */
  const H_STRIPS = '#model-bar, #cue-row, #attach-strip'
  function horizontalScroller(el) {
    // 只认 Element：某些 WebView / 合成事件里 e.target 会是 document 本身，
    // getComputedStyle(document) 直接抛 TypeError，手势当场失效
    for (let n = el; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
      if (n.matches && n.matches(H_STRIPS)) return true
      const cs = getComputedStyle(n)
      if (!/(auto|scroll)/.test(cs.overflowX)) continue
      // 竖向也真的能滚的是页面自己的主滚动区（#msgs 这种）：它横向溢出只是因为里面有长链接、
      // 宽表，右滑照样应该拉抽屉，不能整片让路；真正的小横向条（tab、卡片流）照旧让。
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 4) continue
      if (n.scrollWidth > n.clientWidth + 4) return true
    }
    return false
  }

  /** mouse：鼠标/触控板起手时判定的门槛放大，别把一次文本拖选当成手势 */
  let mouseDrag = false

  function beginAt(x, y, target, mouse) {
    // 登录前没有抽屉；进了壳之后任意一页都能右滑拉出。
    // §242：以前按 body.dataset.view === 'login' 一刀切，而云空间 / 朗读 / 预览 / 通知 /
    // 诊断 / 密码这些二级页也被归进 login，于是它们右滑永远拉不出抽屉。改成只看真态：
    // 登录页在、启动解锁没开、安全提示没确认，这三种情况才不给。
    if ($('screen-login')?.hidden === false && !opened) return
    if ($('lock')?.hidden === false) return
    if ($('safety-mask')?.hidden === false) return
    // §240：搜索页在最上层，右滑不该把抽屉拉到它上面
    if (SPAGE.on) return
    /* §252：看电脑画面是整屏远程画面，手在这里是要操作那台电脑的；
       右滑拉抽屉会让远程画面被推走，拖到一半操作就断了。这一屏一律不让路。 */
    if (LIVE.on) return
    /* §265：题型面板开着时，左右滑是翻上下一题（面板自己接管），
       不能滑出一半抽屉把题目盖住。 */
    if ($('ask-mask') && !$('ask-mask').hidden) return
    /* §267：会话浮卡压在抽屉上时，这一层同样不让路（拖一半把抽屉推开，卡片就悬在对话页上了） */
    const sm = $('sheet-mask')
    if (sm && !sm.hidden && sm.classList.contains('is-float')) return
    if (opened) {
      mode = 'close'
    } else {
      // 整页都能起手，不再要求贴左缘 26px；只有横向可滚的区域让路
      const hit = target && target.nodeType === 1 ? target : document.elementFromPoint(x, y)
      if (horizontalScroller(hit)) return
      mode = 'open'
    }
    dragging = true
    decided = false
    mouseDrag = Boolean(mouse)
    sx = x
    sy = y
    sw = drawerWidth()
    lastX = sx
    lastT = performance.now()
    vx = 0
  }

  /* 判定成横向之后才把抽屉层亮出来：这一步之前只是"手指落下了"，
     很可能是点一下按钮，不能因为一次点击就把整层铺上去。 */
  function beginPull() {
    clearTimeout(hideTimer)
    if (layer.hidden) {
      layer.hidden = false
      paint(0, false)
      void drawer.offsetWidth
    }
    syncBody(false)
    document.body.classList.add('drawer-pull')
  }

  function moveTo(x, y, ev) {
    if (!dragging) return
    const dx = x - sx
    const dy = y - sy

    if (!decided) {
      const gate = mouseDrag ? 24 : 10
      if (Math.abs(dx) < gate && Math.abs(dy) < gate) return
      // 竖向优先：手指是往下翻消息，抽屉一点都不该动
      if (Math.abs(dy) > Math.abs(dx) * 1.1) { dragging = false; return }
      // 方向不对（开的时候往左、关的时候往右）直接放手，交还给页面自己
      if (mode === 'open' ? dx <= 0 : dx >= 0) { dragging = false; return }
      decided = true
      beginPull()
    }

    const now = performance.now()
    const dt = Math.max(1, now - lastT)
    vx = (x - lastX) / dt
    lastDx = dx
    lastX = x
    lastT = now
    const p = clamp(mode === 'open' ? (dx / sw) * 1.08 : 1 + dx / sw, 0, 1)
    paint(p, false)
    if (ev && ev.cancelable) ev.preventDefault()
  }

  function end() {
    if (!dragging) return
    dragging = false
    if (!decided) return // 只是点了一下，没形成手势
    const p = lastP
    if (mode === 'open') {
      /* 豆包的手感：快而短的一划也算数，别逼人非把抽屉拖到三分之一屏。
         距离过了 64px 且手速不慢，就直接开。 */
      if (p > 0.28 || (vx > 0.3 && p > 0.06) || (lastDx > 64 && vx > 0.12)) openDrawer()
      else {
        paint(0, true)
        settleClose()
      }
    } else if (p < 0.68 || (vx < -0.3 && p < 0.96)) {
      paint(0, true)
      settleClose()
    } else {
      openDrawer()
    }
  }

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return
    const t = e.touches[0]
    if (t) beginAt(t.clientX, t.clientY, e.target, false)
  }, { passive: true })
  document.addEventListener('touchmove', (e) => {
    const t = e.touches[0]
    if (t) moveTo(t.clientX, t.clientY, e)
  }, { passive: false })
  document.addEventListener('touchend', end, { passive: true })
  document.addEventListener('touchcancel', end, { passive: true })

  /* 电脑浏览器 / 触屏本的触控板拖拽没有 touch 事件，得单独接一条 pointer，
     否则在电脑上打开这一页，右滑拉抽屉完全没反应（只剩左上角那枚 ≡ 能点）。
     输入框里起手不接管，免得挡住文字拖选。 */
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    // 选区优先：消息选中模式里拖手柄、或页面上已有文字选区时，右滑一律让路，
    // 否则拖到一半被抽屉抢走，选中范围就散了（§168 回归：拖右端手柄只到 32）
    if (document.querySelector('#msgs.is-selecting')) return
    const sel = window.getSelection && window.getSelection()
    if (sel && String(sel).length) return
    const t = e.target
    if (t && t.closest && t.closest('input, textarea, [contenteditable="true"]')) return
    beginAt(e.clientX, e.clientY, t, true)
  }, { passive: true })
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return
    moveTo(e.clientX, e.clientY, e)
  }, { passive: false })
  document.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'mouse') return
    end()
  })
  document.addEventListener('pointercancel', (e) => {
    if (e.pointerType !== 'mouse') return
    end()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && opened) closeDrawer()
  })

  drawerApi.open = () => openDrawer()
  drawerApi.close = (animate = true) => closeDrawer(animate)
  drawerApi.isOpen = () => opened
  drawerApi.refresh = () => { if (opened) renderDrawerList() }
}

/** 抽屉的对外入口：真机上只靠左缘右滑，桌面上（浏览器调试）还能用它把抽屉拉出来。
 *  真正的开合逻辑在 setupDrawer 里，这里只转一手，别在别处再写一份。 */
function openDrawerMenu() { drawerApi.open?.() }

/* ══════════════════════════════ §240 全局搜索页
   抽屉右上那枚放大镜进来：搜索框 + 取消、范围胶囊（全部/消息/对话/资料库）、搜索历史、最近访问。
   数据全走已有通道 —— 会话与正文用本地索引 + /api/chat/search，资料库用 /api/workspace/files。
   历史存 localStorage：同词同范围只留一条，最多 8 条。 */
const SPAGE = { on: false, from: 'drawer', scope: 'all', q: '', edit: false, hist: [], hits: [], loading: false, seq: 0, hitsFor: '', compAt: 0 }
const SPAGE_HIST_KEY = 'eab.m.searchHist'
const SPAGE_TABS = [
  { key: 'all', label: '全部' },
  { key: 'msg', label: '消息' },
  { key: 'chat', label: '对话' },
  { key: 'space', label: '资料库' },
]
const SPAGE_SUFFIX = { msg: '消息', chat: '对话', space: '资料库' }
const ICON_SPAGE_FILE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.4 4.6h7.6l3.6 3.6v11.2H6.4zM13.6 4.8v3.6h3.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'

function spageHistLoad() {
  try {
    const raw = JSON.parse(localStorage.getItem(SPAGE_HIST_KEY) || '[]')
    SPAGE.hist = (Array.isArray(raw) ? raw : [])
      .filter((h) => h && String(h.q || '').trim())
      .map((h) => ({ q: String(h.q).slice(0, 40), scope: SPAGE_SUFFIX[h.scope] ? h.scope : 'all' }))
      .slice(0, 8)
  } catch {
    SPAGE.hist = []
  }
  return SPAGE.hist
}

function spageHistSave() {
  try {
    localStorage.setItem(SPAGE_HIST_KEY, JSON.stringify(SPAGE.hist.slice(0, 8)))
  } catch { /* 存不下也不影响这次搜索 */ }
}

/** 记一条历史：同词同范围只保留最新那一条，超出 8 条把最旧的挤掉 */
function spageHistPush(q, scope) {
  const word = String(q || '').trim()
  if (!word) return
  const keep = SPAGE_SUFFIX[scope] ? scope : 'all'
  SPAGE.hist = [{ q: word, scope: keep }]
    .concat(SPAGE.hist.filter((h) => !(h.q === word && h.scope === keep)))
    .slice(0, 8)
  spageHistSave()
}

function spagePaintTabs() {
  const box = $('spage-tabs')
  if (!box) return
  box.innerHTML = ''
  for (const tab of SPAGE_TABS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'spage-tab' + (tab.key === SPAGE.scope ? ' is-on' : '')
    b.dataset.scope = tab.key
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', tab.key === SPAGE.scope ? 'true' : 'false')
    b.textContent = tab.label
    b.addEventListener('click', () => {
      if (SPAGE.scope === tab.key) return
      SPAGE.scope = tab.key
      spagePaintTabs()
      if (SPAGE.q) spageSearch(true)
      else renderSearchPage()
    })
    box.append(b)
  }
}

/* §242：搜索不再是另开的一层，它就在会话页（#screen-list）上。
   进页 = 把这一屏摆出来 + 按来源填入关键词 + 把光标放进输入框。 */
function openSearchPage(prefill, from) {
  SPAGE.from = from === 'drawer' ? 'drawer' : 'list'
  SPAGE.edit = false
  SPAGE.q = String(prefill || '').trim()
  SPAGE.hits = []
  SPAGE.hitsFor = ''
  SPAGE.loading = false
  SPAGE.seq += 1
  const input = $('spage-input')
  // 输入框先跟上，再切屏：renderSearchPage 以输入框里的字为准，顺序反了预填词会被冲掉
  if (input) input.value = SPAGE.q
  drawerApi.close(false)
  openSessionList()
  spageHistLoad()
  spagePaintTabs()
  if (SPAGE.q) spageSearch(true)
  else renderSearchPage()
  // 资料库那份列表可能还没拉过：进页时顺手取一次，回来补渲染
  if (!SPACE.items.length) void loadSpace().then(() => { if (SPAGE.q) renderSearchPage() })
  setTimeout(() => {
    try { input.focus({ preventScroll: true }) } catch { /* 键盘不弹也不影响用 */ }
  }, 60)
  return true
}

/** back=true 表示是「取消 / 返回键」退的：清掉搜索退回对话页；点结果走人就不动导航 */
function closeSearchPage(back) {
  SPAGE.on = false
  SPAGE.edit = false
  SPAGE.seq += 1
  SPAGE.q = ''
  SPAGE.hits = []
  SPAGE.hitsFor = ''
  const input = $('spage-input')
  if (input) {
    input.value = ''
    try { input.blur() } catch { /* ignore */ }
  }
  if (back) {
    if (S.sessionId) { S.view = 'chat'; go('chat') }
    else landOnChat()
  }
  return true
}

let spageTimer = 0

/** 先问本地（缓存里有就立刻出），再问服务端补正文命中 */
function spageSearch(immediate) {
  const word = String($('spage-input')?.value || '').trim()
  SPAGE.q = word
  SPAGE.seq += 1
  const seq = SPAGE.seq
  const lower = word.toLowerCase()
  clearTimeout(spageTimer)
  if (!word) {
    SPAGE.hits = []
    SPAGE.hitsFor = ''
    SPAGE.loading = false
    renderSearchPage()
    return
  }
  if (SPAGE.hitsFor !== lower) SPAGE.hits = []
  SPAGE.loading = true
  renderSearchPage()
  void searchLocal(word).then((hits) => {
    if (seq !== SPAGE.seq) return
    SPAGE.hits = mergeHits(hits, SPAGE.hitsFor === lower ? SPAGE.hits : [])
    SPAGE.hitsFor = lower
    // 本地那份先铺出来给人看，但远端还没回就不收等待态：
    // 否则本地一条没命中时会先闪一句「没有找到」，过一会儿又冒出结果。
    renderSearchPage()
  })
  spageTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/chat/search?q=${encodeURIComponent(word)}&limit=20`)
      if (seq !== SPAGE.seq) return
      SPAGE.hits = mergeHits(Array.isArray(data?.items) ? data.items : [], SPAGE.hits)
      SPAGE.hitsFor = lower
    } catch {
      // 断网：本地那份就是全部答案，不清已有结果
      if (seq !== SPAGE.seq) return
    }
    SPAGE.loading = false
    renderSearchPage()
  }, immediate ? 0 : 240)
}

function spageEl(tag, cls, text) {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  if (text != null) el.textContent = text
  return el
}

function spageSection(title, right) {
  const head = spageEl('div', 'spage-sec')
  head.append(spageEl('span', 'spage-sec-t', title))
  if (right) head.append(right)
  return head
}

function spageChip(item) {
  const b = spageEl('button', 'spage-chip')
  b.type = 'button'
  b.append(spageEl('span', 'spage-chip-t', item.q + (SPAGE_SUFFIX[item.scope] ? '·' + SPAGE_SUFFIX[item.scope] : '')))
  if (SPAGE.edit) {
    const x = spageEl('span', 'spage-chip-x', '×')
    x.setAttribute('role', 'button')
    x.setAttribute('aria-label', '删除这条记录')
    x.addEventListener('click', (e) => {
      e.stopPropagation()
      SPAGE.hist = SPAGE.hist.filter((h) => h !== item)
      spageHistSave()
      renderSearchPage()
    })
    b.append(x)
    return b
  }
  b.addEventListener('click', () => {
    $('spage-input').value = item.q
    SPAGE.scope = item.scope
    SPAGE.edit = false
    spagePaintTabs()
    spageSearch(true)
  })
  return b
}

function spageHistBlock() {
  const box = spageEl('div', 'spage-block')
  const acts = spageEl('span', 'spage-acts')
  if (SPAGE.edit) {
    const clear = spageEl('button', 'spage-act', '全部删除')
    clear.type = 'button'
    clear.addEventListener('click', () => {
      SPAGE.hist = []
      spageHistSave()
      SPAGE.edit = false
      renderSearchPage()
    })
    const done = spageEl('button', 'spage-act is-main', '完成')
    done.type = 'button'
    done.addEventListener('click', () => {
      SPAGE.edit = false
      renderSearchPage()
    })
    acts.append(clear, done)
  } else {
    const manage = spageEl('button', 'spage-act', '管理')
    manage.type = 'button'
    manage.addEventListener('click', () => {
      SPAGE.edit = true
      renderSearchPage()
    })
    acts.append(manage)
  }
  box.append(spageSection('搜索历史', acts))
  const chips = spageEl('div', 'spage-chips')
  for (const item of SPAGE.hist) chips.append(spageChip(item))
  box.append(chips)
  return box
}

/** 时间只剩"多久以前"这一种说法：今天给相对时间，更早给月/日 */
function spageTime(value) {
  const t = typeof value === 'number' ? value : Date.parse(value || '')
  if (!Number.isFinite(t) || !t) return ''
  const diff = Date.now() - t
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const d = new Date(t)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function spageRow(opts) {
  const b = spageEl('button', 'spage-row' + (opts.cls ? ' ' + opts.cls : ''))
  b.type = 'button'
  const ico = spageEl('span', 'spage-row-ico')
  ico.innerHTML = opts.icon
  const main = spageEl('span', 'spage-row-main')
  main.append(spageEl('span', 'spage-row-t', opts.title))
  if (opts.sub) main.append(spageEl('span', 'spage-row-sub', opts.sub))
  b.append(ico, main)
  // 没有时间就不占位：留个空格子比不写更难看
  if (opts.time) b.append(spageEl('span', 'spage-row-time', opts.time))
  if (opts.onClick) b.addEventListener('click', opts.onClick)
  return b
}

function spageFuzzy(text, low) {
  if (!low) return true
  let i = 0
  for (let k = 0; k < text.length && i < low.length; k += 1) {
    if (text[k] === low[i]) i += 1
  }
  return i === low.length
}

/** 一次算齐三路：对话（标题 + 正文命中的会话）、消息（正文片段）、资料库（文件名） */
function spageResults() {
  const low = SPAGE.q.toLowerCase()
  const chats = []
  const seen = new Set()
  for (const s of S.sessions) {
    if (!spageFuzzy(String(s.title || '未命名对话').toLowerCase(), low)) continue
    chats.push(s)
    seen.add(s.id)
  }
  for (const h of SPAGE.hits) {
    if (seen.has(h.sessionId)) continue
    const s = S.sessions.find((x) => x.id === h.sessionId)
    if (s) {
      chats.push(s)
      seen.add(h.sessionId)
    }
  }
  const msgs = SPAGE.hits.filter((h) => h.matchedIn !== 'title').slice(0, 20)
  const files = SPACE.items
    .filter((f) => !String(f.relPath || '').endsWith('/.gitkeep'))
    .filter((f) => String(f.name || f.relPath || '').toLowerCase().includes(low))
    .slice(0, 20)
  return { chats, msgs, files }
}

function renderSearchPage() {
  const hist = $('spage-hist')
  const all = $('spage-all')
  const results = $('spage-results')
  if (!hist || !all || !results) return
  // 框里的字才是事实：安卓 WebView 的输入法可能只发 isComposing=true 的 input、
  // 只发 compositionend，或者一个都不发。只要框里有字，下面就必须是搜索结果。
  const typed = String($('spage-input')?.value || '').trim()
  if (typed !== SPAGE.q) SPAGE.q = typed
  hist.innerHTML = ''
  results.innerHTML = ''
  const searching = Boolean(SPAGE.q)
  SPAGE.on = searching
  hist.hidden = searching
  all.hidden = searching
  results.hidden = !searching
  // 范围胶囊只在搜的时候有用，列表态不占位置
  const tabs = $('spage-tabs')
  if (tabs) tabs.hidden = !searching
  if (searching) {
    if (tabs && !tabs.children.length) spagePaintTabs()
  } else {
    // 这一屏同时也是首页，不经过 openSearchPage 的时候历史还没读进来
    if (!SPAGE.hist.length) spageHistLoad()
    if (SPAGE.hist.length || SPAGE.edit) hist.append(spageHistBlock())
    renderSessions()
    return
  }
  const body = results
  const word = SPAGE.q
  const { chats, msgs, files } = spageResults()
  const want = (k) => SPAGE.scope === 'all' || SPAGE.scope === k
  let shown = 0
  const addBlock = (title, nodes) => {
    if (!nodes.length) return
    shown += nodes.length
    const box = spageEl('div', 'spage-block')
    box.append(spageSection(title))
    const list = spageEl('div', 'spage-rows')
    for (const n of nodes) list.append(n)
    box.append(list)
    body.append(box)
  }
  const remember = () => spageHistPush(word, SPAGE.scope)
  if (want('chat')) {
    addBlock('对话', chats.map((s) => spageRow({
      icon: sessionGlyph(isWorkSession(s)),
      title: s.title || '未命名对话',
      sub: s.projectName || '',
      time: spageTime(s.updatedAt || s.createdAt),
      onClick: () => {
        remember()
        closeSearchPage(false)
        openChat(s.id, s.title)
      },
    })))
  }
  if (want('msg')) {
    addBlock('消息', msgs.map((h) => {
      const owner = S.sessions.find((x) => x.id === h.sessionId)
      return spageRow({
        cls: 'is-msg',
        icon: ICON_SESSION_CHAT,
        title: owner?.title || h.title || '对话',
        sub: h.snippet || '',
        time: spageTime(Number(h.at) || null),
        onClick: () => {
          remember()
          closeSearchPage(false)
          openChat(h.sessionId, owner?.title || h.title)
        },
      })
    }))
  }
  if (want('space')) {
    addBlock('资料库', files.map((f) => spageRow({
      icon: ICON_SPAGE_FILE,
      title: f.name || f.relPath || '文件',
      time: spageTime(f.updatedAt),
      onClick: () => {
        remember()
        closeSearchPage(false)
        void openSpace()
      },
    })))
  }
  if (!shown) body.append(spageEl('p', 'spage-empty', SPAGE.loading ? '正在检索…' : `没有找到“${word}”`))
  else if (SPAGE.loading) body.append(spageEl('p', 'spage-hint', '正在补搜正文…'))
}

$('spage-cancel').addEventListener('click', () => closeSearchPage(true))
/* 安卓 WebView 的输入法有三种表现：正常给 input、只给 isComposing=true 的 input（不给
   compositionend）、以及上屏后什么事件都不给。只挂事件会让"框里有字、下面还是全量列表"
   同时出现，所以这里三层收口：事件到了立刻搜；合成期用"静默 620ms 就当上屏"兜底；
   聚焦期间每 400ms 对一次框里的值，事件全丢也跑不掉。 */
let spageCompTimer = 0
let spageWatchTimer = 0
function spageCompAlive() {
  return SPAGE.compAt > 0 && Date.now() - SPAGE.compAt < 620
}
function spageArmCompWatch() {
  clearTimeout(spageCompTimer)
  spageCompTimer = setTimeout(() => {
    spageCompTimer = 0
    SPAGE.compAt = 0
    spageResync(false)
  }, 620)
}
function spageResync(immediate) {
  const input = $('spage-input')
  if (!input) return
  if (String(input.value || '').trim() === SPAGE.q) return
  spageSearch(immediate)
}
$('spage-input').addEventListener('input', (e) => {
  if (e.isComposing) { SPAGE.compAt = Date.now(); spageArmCompWatch(); return }
  SPAGE.compAt = 0
  clearTimeout(spageCompTimer)
  spageSearch(false)
})
$('spage-input').addEventListener('compositionstart', () => { SPAGE.compAt = Date.now(); spageArmCompWatch() })
$('spage-input').addEventListener('compositionupdate', () => { SPAGE.compAt = Date.now(); spageArmCompWatch() })
$('spage-input').addEventListener('compositionend', () => {
  SPAGE.compAt = 0
  clearTimeout(spageCompTimer)
  spageResync(true)
  requestAnimationFrame(() => spageResync(true))
})
$('spage-input').addEventListener('focus', () => {
  clearInterval(spageWatchTimer)
  spageWatchTimer = setInterval(() => {
    const input = $('spage-input')
    if (!input || document.activeElement !== input) return
    if (spageCompAlive()) return
    spageResync(false)
  }, 400)
})
$('spage-input').addEventListener('blur', () => {
  clearInterval(spageWatchTimer)
  spageWatchTimer = 0
})
$('spage-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSearchPage(true); return }
  if (e.key !== 'Enter' || e.isComposing || Number(e.keyCode) === 229) return
  e.preventDefault()
  spageHistPush($('spage-input').value, SPAGE.scope)
  try { $('spage-input').blur() } catch { /* ignore */ }
  spageSearch(true)
})

/* 右滑返回已经撤掉：对话页现在就是首页，右边没有"列表"这一层可以退回去。
   要看全部对话、任务、我的，走左侧抽屉；要换会话，抽屉里「最近」直接点。
   抽屉自己的左缘右滑手势在 setupDrawer() 里，跟这条无关。 */
setupLongPress()
setupSelection()

/* ══════════════════════════════ 发送与流式 */

let liveBubble = null
let liveText = ''
let liveMetaText = ''
let liveRows = []
let liveProc = null
// 这一轮流里下发的题卡：服务端快照只带题面不带选项，覆盖时间线时要把它补回去
let liveClarifyAsk = null
let liveStartedAt = 0
let liveProcTimer = 0
const TYPING_HTML = '<span class="typing"><i></i><i></i><i></i></span>'

/* §298 流只画在它自己那条会话里

   以前这一屏的流式状态（气泡、正文、过程）是全局的一份，没记「这是哪条会话的」。
   于是：在 A 里发一句 → 切到 B，A 那边的增量还在往下走，pushDelta/ensureLiveProc
   看到 liveBubble 已经空了就新起一个气泡，直接 append 进当前屏 —— A 的回答就长到 B 里去了。

   现在每一轮带一个 turn 票据，只有「票据还是屏上这一张」且「会话也还是那一条」时才碰 DOM：
   切走了就静默收口（服务端照旧写库，回来一刷就有），折回来还接着长。 */
let liveTurn = null
let turnSeq = 0

function newLiveTurn(sessionId) {
  turnSeq += 1
  // 标题一起记下来：切走以后再收尾，通知里写的还是这条会话自己的名字
  return { id: turnSeq, sessionId: sessionId || null, title: S.sessionTitle || null, text: '' }
}

function liveOwns(turn) {
  return Boolean(turn) && liveTurn === turn && (turn.sessionId || null) === (S.sessionId || null)
}

function resetStreamView() {
  liveBubble = null
  liveText = ''
  livePaintLast = ''
  liveMetaText = ''
  liveRows = []
  liveProc = null
  liveStartedAt = 0
  liveClarifyAsk = null
  clearTimeout(liveProcTimer)
  liveProcTimer = 0
}

/** 只是"解绑"：屏上这份引用和两个合帧定时器放掉，这一轮攒的正文与过程留着，
    折回来 pushDelta 会看着 liveText 接着画；liveTurn 不动，旧轮次也没机会写进别人的屏 */
function detachStreamView() {
  liveBubble = null
  liveProc = null
  livePaintLast = ''
  clearTimeout(liveProcTimer)
  liveProcTimer = 0
  clearTimeout(livePaintTimer)
  livePaintTimer = 0
}

function startLiveBubble(turn) {
  if (!liveOwns(turn)) return null
  // 远端回合会被多条事件反复触发 resume：气泡只能有一个，否则同一段文字会一层层叠加
  if (liveBubble && liveBubble.isConnected) {
    const wrap = liveBubble.parentElement
    return { wrap, bubble: liveBubble, meta: wrap?.querySelector('.msg-meta') || null }
  }
  const wrap = document.createElement('div')
  wrap.className = 'msg ai'
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.innerHTML = TYPING_HTML
  const meta = document.createElement('div')
  meta.className = 'msg-meta'
  meta.hidden = true
  wrap.append(bubble, meta)
  $('msgs').append(wrap)
  updateChatEmpty()
  liveBubble = bubble
  /* §298 这里不再把 liveText 清空：正文在开轮时就由 resetStreamView 清过了。
     切走再折回来的那一轮，liveBubble 是空的、liveText 还是半篇 —— 清掉等于从头重画半段 */
  livePaintLast = ''
  liveStartedAt = liveStartedAt || Date.now()
  scrollBottom(true)
  return { wrap, bubble, meta }
}

/** 过程条按需长出来：没有思考也没有工具的一轮，界面和以前完全一样 */
function ensureLiveProc(turn) {
  if (!liveOwns(turn)) return null
  if (liveProc && liveProc.isConnected) return liveProc
  if (!liveBubble) startLiveBubble(turn)
  const wrap = liveBubble?.parentElement
  if (!wrap) return null
  // 默认收起：铺开的话正文会被顶到半屏以下，收尾一折叠又弹回来。
  // 想看过程点一下标题栏（bar 自己会展开），正文位置不动。
  liveProc = buildProc(liveRows, { open: false, running: true })
  // 记住这一轮是什么时候开始的：「思考中 3s」按它算
  if (liveProc) liveProc._startedAt = liveStartedAt
  if (liveProc) wrap.insertBefore(liveProc, liveBubble)
  return liveProc
}

/** 流式 token 一秒几十次，标题与条目合并到 120ms 重画一次 */
function scheduleProc(turn) {
  if (liveProcTimer) return
  // §276 差分之后一次重画只碰变化的行，间隔可以放密一点：思考看起来是「一直往外长」而不是一跳一跳
  liveProcTimer = setTimeout(() => {
    liveProcTimer = 0
    if (!liveOwns(turn)) return
    if (liveProc) paintProc(liveProc, liveRows, S.streaming)
  }, 90)
}

function pushReasoning(text, turn) {
  if (!liveOwns(turn)) return
  const piece = String(text || '')
  if (!piece) return
  const last = liveRows[liveRows.length - 1]
  const at = Math.max(1, Date.now() - liveStartedAt)
  if (last && last.kind === 'reasoning') {
    last.text += piece
    last.at = at
  } else {
    liveRows.push({ kind: 'reasoning', at, text: piece, name: '', toolId: '', status: '', summary: '', durationMs: 0 })
  }
  ensureLiveProc(turn)
  scheduleProc(turn)
}

function pushTool(data, turn) {
  if (!liveOwns(turn)) return
  liveRows.push({
    kind: 'tool',
    at: Date.now() - liveStartedAt,
    text: '',
    name: String(data?.name || ''),
    toolId: String(data?.toolId || ''),
    status: 'running',
    summary: '',
    durationMs: 0,
    id: String(data?.id || ''),
    // 流式里也把入参带上：工具还没返回时点开就能先看它要干什么
    args: data?.args && typeof data.args === 'object' ? data.args : null,
  })
  ensureLiveProc(turn)
  scheduleProc(turn)
}

function pushToolResult(data, turn) {
  if (!liveOwns(turn)) return
  const id = String(data?.id || '')
  for (let i = liveRows.length - 1; i >= 0; i -= 1) {
    const row = liveRows[i]
    if (row.kind !== 'tool' || row.id !== id) continue
    row.status = data.status === 'error' ? 'error' : 'done'
    row.summary = String(data.summary || '')
    row.durationMs = Number(data.durationMs) || 0
    break
  }
  scheduleProc(turn)
}

/** 远端回合的快照是权威值：整条时间线覆盖，避免轮询把同一段过程叠加两遍 */
function syncLiveTimeline(timeline, toolCalls, turn) {
  if (!liveOwns(turn)) return
  if (!Array.isArray(timeline) || !timeline.length) return
  const wasAsk = askRow
  liveRows = normTimeline({ timeline, toolCalls })
  // 服务端快照里的题卡只有题面：选项和答没答只在本端，覆盖后要补回去
  if (liveClarifyAsk) {
    const keep = attachClarifyStep(liveRows, liveClarifyAsk, { root: liveBubble?.parentElement?.dataset.id || '' })
    // 面板正开着：行的对象换了，面板得跟着换到新那份，否则点选写进了已废弃的行
    if (wasAsk && keep && clarifyStateOf(keep) === 'pending') askRow = keep
  }
  ensureLiveProc(turn)
  if (liveProc) paintProc(liveProc, liveRows, true)
}

/** 正文只画结论：流式里漏出来的 <tool_call> 也当场剥掉 */
function paintLiveText(turn) {
  if (!liveOwns(turn)) return
  if (!liveBubble) return
  const { text } = cleanAnswer(liveText)
  if (text) {
    liveBubble.hidden = false
    liveBubble.innerHTML = formatText(text)
    enhanceContent(liveBubble)
    return
  }
  if (S.streaming || !liveRows.length) {
    liveBubble.hidden = false
    liveBubble.innerHTML = TYPING_HTML
    return
  }
  // 这一轮只产出了工具调用：正文留空，过程在折叠条里
  liveBubble.innerHTML = ''
  liveBubble.hidden = true
}

/** 整段覆盖而不是追加：服务端快照是权威值，追加会重复 */
function setLiveText(text, turn) {
  if (!liveOwns(turn)) return
  turn.text = text || ''
  startLiveBubble(turn)
  liveText = turn.text
  flushLivePaint(turn)
}

/* §150：出字不再「来一段就整篇重排一次」。按 32ms 一档合帧，
   手机上长回答的 CPU 直接砍一半，肉眼看还是连续在长。 */
const LIVE_PAINT_MS = 32
let livePaintTimer = 0
let livePaintLast = ''

/* §276 长回答不再固定 32ms 一帧：正文每帧都是整篇重排，越长越贵（4KB 一帧桌面 0.6ms、
   手机 WebView 3~5ms），而人读长文本来就慢。按长度分三档，短文反而给得比原来更快。 */
function liveFrameMs() {
  const n = liveText.length
  if (n < 1500) return 28
  if (n < 6000) return 56
  return 96
}

function schedulePaintLiveText(turn) {
  if (livePaintTimer) return
  livePaintTimer = setTimeout(() => {
    livePaintTimer = 0
    if (!liveOwns(turn)) return
    const now = cleanAnswer(liveText).text
    if (now === livePaintLast) return
    livePaintLast = now
    // §231 一次增量可能就是几屏（长段落、代码块、表格）：先看改之前贴不贴底，
    // 贴过就强制追到底，别再拿"改完差了多少"当门槛——那等于一掉队就永远不跟了
    const was = atBottom(240)
    paintLiveText(turn)
    scrollBottom(was)
  }, liveFrameMs())
}

/** 收尾、快照、停止这些地方要立刻看到最后一版，不吃那 32ms */
function flushLivePaint(turn) {
  if (livePaintTimer) {
    clearTimeout(livePaintTimer)
    livePaintTimer = 0
  }
  if (!liveOwns(turn)) return
  livePaintLast = cleanAnswer(liveText).text
  const was = atBottom(240)
  paintLiveText(turn)
  scrollBottom(was)
}

function pushDelta(text, turn) {
  if (!turn) return
  /* §298 正文在"这一轮"身上攒，不只在屏上那份：切走期间到达的字不能丢，
     否则折回来以后会从断口接着写（看着像中间少了一段），要等 done 整篇覆盖才补齐 */
  turn.text = (turn.text || '') + text
  if (!liveOwns(turn)) return
  if (!liveBubble) startLiveBubble(turn)
  liveText = turn.text
  schedulePaintLiveText(turn)
}

function setLiveMeta(text, turn) {
  if (!liveOwns(turn)) return
  if (!liveBubble) return
  const wrap = liveBubble.parentElement
  const meta = wrap?.querySelector('.msg-meta')
  if (!meta) return
  liveMetaText = text || ''
  meta.hidden = !liveMetaText
  meta.textContent = liveMetaText
}

/** 一轮结束：过程条停在「执行过程 · N 步 · 时长」，不再有脉冲 */
function finishLiveProc(turn) {
  if (!liveOwns(turn)) return
  if (!liveProc) return
  const tail = liveRows[liveRows.length - 1]
  if (tail && tail.kind === 'reasoning') {
    const elapsed = Date.now() - liveStartedAt
    if (elapsed > tail.at) tail.at = elapsed
  }
  paintProc(liveProc, liveRows, false)
  // 结束时空正文且没有过程，气泡就不留一块空白
  if (!cleanAnswer(liveText).text && !liveRows.length && liveBubble) {
    liveBubble.hidden = false
    liveBubble.innerHTML = ''
  }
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

/* §204 幂等键：服务端只认 msg_ 开头的 id，并会直接把它当消息 id 存下来 ——
   离线补发时用它和服务端那份对账，重发不会多出一条。 */
function newCid() {
  let out = ''
  while (out.length < 32) out += Math.random().toString(16).slice(2)
  return 'msg_' + out.slice(0, 32)
}

// 网络层失败（没网、DNS 挂了、服务端没起来）：这类才排队重试；HTTP 4xx/5xx 是另一回事
function isNetError(err) {
  if (!err) return false
  if (err.name === 'TypeError') return true
  // 附件走的是 XHR：断网时它抛的是「网络中断」，和 fetch 的 TypeError 是一回事
  return /Failed to fetch|NetworkError|network error|Load failed|fetch failed|网络中断|网络异常/i.test(String(err.message || ''))
}

/** 已经确定没网时，任何一次传失败都按网络错误处理：否则整条消息既发不出去也排不进队列 */
function asNetError(err) {
  if (err && !isNetError(err) && navigator.onLine === false) return new TypeError('Failed to fetch')
  return err
}

async function sendTurn(text, attachments = [], opts = {}) {
  const ready = attachments.filter((a) => a && (a.workspaceFileId || a.localId || a.dataUrl))
  // §295 临时画面（通话里那一帧）只进请求体，不进屏上的气泡：豆包那边对话里不留截图
  const shown = ready.filter((a) => a.ephemeral !== true)
  const payload = { text, stream: true, clientMessageId: newCid() }
  // 题卡作答走隐藏续跑：不占一条用户气泡，答案只作为这一轮的输入（跟网页端同口径）
  if (opts.clarify) Object.assign(payload, opts.clarify)
  if (S.sessionId) payload.sessionId = S.sessionId
  // 思考档位属于本轮：模型存在会话上，这里只把档位带过去
  const picked = activePick()
  if (picked.effort) payload.reasoningEffort = picked.effort
  if (ready.length) {
    payload.attachments = ready.map((a) => {
      if (a.ephemeral) {
        return { name: a.name, size: a.size, type: a.type, dataUrl: a.dataUrl, ephemeral: true }
      }
      const one = { name: a.name, size: a.size, type: a.type }
      if (a.workspaceFileId) {
        one.workspaceFileId = a.workspaceFileId
        one.workspaceRelPath = a.relPath
      } else {
        one.localId = a.localId
      }
      return one
    })
  }
  /* 三颗胶囊也要随这一轮带过去：新会话靠它把执行位置、项目、技能模式落在首条消息上；
     已有会话服务端以库内为准，重复传同样的值无害。 */
  const caps = S.caps || EMPTY_CAPS
  payload.environment = caps.target === 'local' ? 'local' : caps.target === 'cloud' ? 'cloud' : 'none'
  if (caps.target === 'local' && caps.deviceId) payload.deviceId = caps.deviceId
  // 纯对话那一档不落文件：就算状态里还留着项目，也不往这一条上带
  if (caps.projectId && caps.target !== 'chat') {
    payload.spaceKind = caps.projectOrigin === 'cloud' ? 'cloud' : 'local'
    payload.spaceId = caps.projectId
    payload.projectMode = 'task'
  }
  if (caps.mode) payload.mode = caps.mode
  // §291 通话里选的情景与"这一轮是从耳朵进来的"一起带过去，服务端按它换口径
  if (opts.scene) payload.scene = opts.scene
  if (opts.live) payload.live = true

  const userNode = opts.hidden ? null : addMessage('user', text, { attachments: shown })
  // 新的一轮从零开始攒时间线，上一轮的过程不能跟过来
  resetStreamView()
  /* §298 这一轮把屏占了，并记下它是给哪条会话画的：会话一切走，下面所有上屏动作自动静默 */
  const turn = newLiveTurn(S.sessionId)
  liveTurn = turn
  S.streaming = true
  S.abort = new AbortController()
  // 停止键要停的是"这一轮自己的请求"：切走再折回来时靠它接上
  turn.abort = S.abort
  syncSend()
  let aborted = false
  let queued = false
  const { meta } = startLiveBubble(turn) || {}

  try {
    // 附件还没上服务端就在这儿补传：真没网会抛网络错误，落到下面整条进队列
    if (payload.attachments) await ensureAttachmentsUploaded(payload.attachments)
    const res = await fetch(withAs('/api/chat/messages'), {
      method: 'POST',
      credentials: 'include',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
      signal: S.abort.signal,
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
        /* §298 新会话的 id 一到，票据上先记一份（它属于这一轮，人切走了也得记住）；
           但"还占不占着屏"要在改票据之前判 —— 改完票据再去比会话，新对话恰好会判成"不是我的" */
        const stillMine = liveOwns(turn)
        if (data.sessionId) turn.sessionId = data.sessionId
        if (data.sessionId && !S.sessionId && stillMine) {
          S.sessionId = data.sessionId
          history.replaceState({ t: 'chat', id: data.sessionId }, '', `#c=${encodeURIComponent(data.sessionId)}`)
          // 这条会话刚建出来：把进门时选的模型与档位补写上去，否则下一次刷新就丢了
          if (S.draft) {
            const draft = S.draft
            savePick(draft.modelId, draft.effort).catch(() => {})
          }
          syncModelChip()
          // 胶囊选择已经随首条消息落在会话上：草稿作废，技能模式记进本地缓存
          S.capsDraft = null
          if (S.caps.mode) S.modes[data.sessionId] = S.caps.mode
        }
        if (data.modelName) setLiveMeta(data.autoSelected ? `${data.modelName} · 自动` : data.modelName, turn)
        // 这条回答的服务端 id：评价、举报这些要按 id 落库的动作全靠它
        if (liveOwns(turn) && data.messageId && liveBubble?.parentElement) liveBubble.parentElement.dataset.id = String(data.messageId)
        return
      }
      if (name === 'delta') { pushDelta(data.text || '', turn); return }
      if (name === 'status') { setLiveMeta(data.text || '', turn); return }
      // 思考与工具进时序思维链，不再挤进气泡正文，也不再用一行文案顶替
      if (name === 'reasoning') { pushReasoning(data.text || '', turn); return }
      if (name === 'tool') { pushTool(data, turn); return }
      if (name === 'tool_result') { pushToolResult(data, turn); return }
      if (name === 'tool_delta' || name === 'phase') return
      if (name === 'error') {
        showTurnError(data.message || '这一轮没跑完', turn)
        pushNotice('fail', {
          title: turn.title || '这一轮没跑完',
          body: noticeBrief(data.message || ''),
          sessionId: turn.sessionId,
        })
        return
      }
      if (name === 'done') {
        // 这一轮确实上屏了：本机留的附件原件可以清
        void attachRelease(ready)
        // 收口这一版是权威值：票据上那份一起覆盖，切回来时看到的也是整篇
        if (data.text) turn.text = data.text
        if (liveOwns(turn)) liveText = turn.text
        paintLiveText(turn)
        finishLiveProc(turn)
        const parts = []
        if (data.modelName) parts.push(data.modelName)
        if (data.timing?.totalMs) parts.push(duration(data.timing.totalMs))
        setLiveMeta(parts.join(' · '), turn)
        // 跑完才推：跑到一半切走又切回来的人，不该被半截结果叫一次
        pushNotice('task', {
          title: turn.title || '这一轮跑完了',
          body: noticeBrief(data.text || liveText || ''),
          sessionId: turn.sessionId,
        })
        return
      }
      if (name === 'approval' || name === 'clarify') {
        // 工具审批与题卡都在会话里直接出，点一下就能继续这一轮
        if (!liveOwns(turn)) {
          // §298 人已经不在这一轮上：卡片不往别人的会话里插，只留个通知
          pushNotice('confirm', {
            title: turn.title || '要你确认一下',
            body: noticeBrief(data.text || data.prompt || (name === 'clarify' ? data.clarify?.question : '') || '回来点一下继续'),
            sessionId: turn.sessionId,
          })
          return
        }
        if (name === 'approval' && data.approval) {
          setLiveMeta('等你确认', turn)
          upsertApproval({ ...data.approval, id: data.approval.id || data.approval.approvalId })
        } else if (name === 'clarify' && data.clarify && typeof data.clarify === 'object') {
          setLiveMeta('等你选一下', turn)
          liveClarifyAsk = data.clarify
          // 题卡是思维链里的一步：摊开过程、把这一步画进去，选项另从底部弹出（§264）
          const step = attachClarifyStep(liveRows, data.clarify, { root: liveBubble?.parentElement?.dataset.id || '' })
          ensureLiveProc(turn)
          if (liveProc) {
            openProc(liveProc)
            paintProc(liveProc, liveRows, true)
          }
          if (step) openAskSheet(step)
        } else if (name === 'clarify') {
          // 别的端已经答过这道题：本端那一步就地收掉
          for (const row of liveRows) {
            if (row.kind !== 'clarify' || clarifyStateOf(row) !== 'pending') continue
            row.state = 'answered'
            row.answer = row.answer || '已在另一处答过'
          }
          if (liveProc) paintProc(liveProc, liveRows, S.streaming)
          setLiveMeta('', turn)
        } else {
          setLiveMeta('等你确认', turn)
        }
        pushNotice('confirm', {
          title: turn.title || '要你确认一下',
          body: noticeBrief(data.text || data.prompt || (name === 'clarify' ? data.clarify?.question : '') || '回来点一下继续'),
          sessionId: turn.sessionId,
        })
      }
    })
  } catch (err) {
    // 用户主动停止：已经吐出来的正文留着，不算失败
    if (err?.name === 'AbortError') {
      aborted = true
      if (liveOwns(turn) && liveBubble) {
        const wrap = liveBubble.parentElement
        const meta = wrap?.querySelector('.msg-meta')
        if (meta) { meta.hidden = false; meta.textContent = '已停止' }
      }
    } else if (isNetError(err) && payload.sessionId && !opts.hidden) {
      // §204 断网/连不上：不报错，这条进队列，联网后自己补发
      // §295 排队只留这句话：通话里那一帧是几秒前的，补发时再当成"现在"就是假的
      queued = true
      const queuedPayload = payload.attachments
        ? { ...payload, attachments: payload.attachments.filter((a) => a.ephemeral !== true) }
        : payload
      if (queuedPayload.attachments && !queuedPayload.attachments.length) delete queuedPayload.attachments
      void queueTurn(queuedPayload, text, shown, userNode)
    } else if (isNetError(err)) {
      showTurnError(opts.hidden ? '联网后再选一次' : '新对话要先联网', turn)
    } else {
      showTurnError(err.message || '发送失败', turn)
    }
  } finally {
    /* §298 换过会话就不动界面：这一轮的正文与过程只活在它自己那条会话里，
       切回来时 loadMessages 一刷就是完整的一轮，进度与停止键也不会串到别人身上 */
    const owns = liveOwns(turn)
    if (owns) {
      // 已经排进队列：占位的回答气泡不该留在屏上
      if (queued && liveBubble) {
        liveBubble.parentElement?.remove()
        liveBubble = null
      }
      // 合帧的那一版可能还没落地：收尾先把最后一版画出来，再收气泡
      flushLivePaint(turn)
      finishLiveProc(turn)
      const answer = cleanAnswer(liveText).text
      if (liveBubble) {
        if (answer) {
          liveBubble.hidden = false
        } else if (liveRows.length) {
          // 只有工具调用的一轮：正文留空，过程在折叠条里，不留空气泡
          liveBubble.innerHTML = ''
          liveBubble.hidden = true
        } else {
          liveBubble.innerHTML = aborted ? '<p>已停止</p>' : '<p>这一轮没有产出正文。</p>'
        }
        if (answer) attachActions(liveBubble.parentElement, answer)
        // §283 播报开关开着：这一轮答完就念（同一颗气泡只念一次）
        if (answer && !aborted) autoSpeakAnswer(answer, liveBubble.parentElement)
      }
      liveBubble = null
      S.streaming = false
      S.abort = null
      syncSend()
      // 新会话的第一句话同时当标题用，避免一直显示"新对话"。题卡作答不参与取名
      if (!S.sessionTitle && !opts.hidden) {
        const label = text || shown.map((a) => a.name).join('、')
        S.sessionTitle = label.length > 18 ? `${label.slice(0, 18)}…` : label
        setChatTitle(S.sessionTitle)
      }
    }
    // 这一轮到此为止：票据作废，屏上那点残留引用一并放掉（不是自己那轮就别碰）
    if (liveTurn === turn) {
      liveTurn = null
      liveBubble = null
      liveProc = null
    }
    loadSessions()
    /* §299 这一轮刚落库：本机那份也跟着更到最新，断网再进来才看得到刚才这一段 */
    if (!queued && turn.sessionId) void mirrorRefresh(turn.sessionId)
  }
}

/* §204 离线发消息：屏上先落一条「待发送」，消息进队列 + 本地待发存储。
   只对已有会话生效 —— 新会话要服务端发 id，离线建不出来，仍然提示联网。 */
async function queueTurn(payload, text, ready, node) {
  const sid = payload.sessionId
  const cid = payload.clientMessageId
  if (!sid || !cid) return
  const at = Number(payload.queuedAt) || Date.now()
  if (node) {
    node.dataset.pending = 'wait'
    node.dataset.cid = cid
    let meta = node.querySelector('.msg-meta')
    if (!meta) {
      meta = document.createElement('div')
      meta.className = 'msg-meta'
      node.append(meta)
    }
    meta.hidden = false
    meta.textContent = '待发送'
  }
  await pendingAdd(sid, {
    id: 'local:' + cid,
    cid,
    role: 'user',
    text,
    createdAt: new Date(at).toISOString(),
    pending: 'wait',
    // 原始请求原样留一份：重发要连附件、模型、思考档一起带上
    payload: { ...payload },
    meta: ready.length ? { attachments: ready.map(attachSlim) } : null,
  })
  await outboxAdd('send', sid, { ...payload, sessionId: sid, queuedAt: at })
  // §298 排队的是别的会话：别把现在这一屏的阅读位置拽到底
  if (sid === S.sessionId) syncToBottom()
}

// 队列里那条在屏上时，状态跟着变（补发失败要当场看见）
function markPendingByCid(sid, cid, state) {
  if (!sid || sid !== S.sessionId) return
  const node = document.querySelector('#msgs .msg[data-cid="' + cid + '"]')
  if (!node) return
  node.dataset.pending = state || ''
  const meta = node.querySelector('.msg-meta')
  if (meta) meta.textContent = state === 'fail' ? '发送失败' : '待发送'
}

/* ══════════════════════════════ §210 待发消息：撤回 / 改完再发 / 重发
   队列里那几条是用户真要说的话。发不出去只在气泡下写一行「待发送」，等于把问题留给用户：
   要么收回来改，要么重发。三个动作都只动本机，不碰服务端 —— 没发出去的东西，服务端本来就没有。 */

function pendingNodeOf(cid) {
  return document.querySelector('#msgs .msg[data-cid="' + cid + '"]')
}

async function outboxHasSeq(seq) {
  return Boolean(await mirrorDo('outbox', 'readonly', (st) => st.get(seq)))
}

async function outboxDropSend(cid) {
  let n = 0
  for (const r of await outboxRows()) {
    if (!r || r.op !== 'send') continue
    if (String((r.payload || {}).clientMessageId || '') !== cid) continue
    await mirrorDo('outbox', 'readwrite', (st) => st.delete(r.seq))
    n += 1
  }
  return n
}

/** 撤回：队列删掉、本地待发删掉、屏上拿走。正在外推的那条撤不了（撤了会变成"发出去但没人知道"） */
async function withdrawPending(sid, cid) {
  if (!sid || !cid) return false
  if (cid === outboxSending) return false
  await outboxDropSend(cid)
  await pendingDrop(sid, cid)
  const node = pendingNodeOf(cid)
  if (node) {
    node.remove()
    repaintTimes()
    updateChatEmpty()
    syncToBottom()
  }
  return true
}

/** 重发：把那条请求原样再排一次队；没有原始请求的老数据，用正文和幂等键重拼 */
async function retryPending(sid, cid) {
  if (!sid || !cid) return false
  const row = (await pendingRows(sid)).find((r) => r && r.cid === cid)
  if (!row) return false
  const base = row.payload && typeof row.payload === 'object' ? row.payload : {}
  const payload = { ...base, sessionId: sid, clientMessageId: cid, text: base.text ?? row.text ?? '', stream: true }
  await pendingMark(sid, cid, 'wait')
  markPendingByCid(sid, cid, 'wait')
  await outboxAdd('send', sid, { ...payload, queuedAt: Date.now() })
  void outboxFlush()
  return true
}

/** 选一次文件就走（点取消也不会留下节点） */
function pickFilesTemp() {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.hidden = true
    input.addEventListener('change', () => {
      const files = Array.from(input.files || [])
      input.remove()
      resolve(files)
    })
    document.body.append(input)
    input.click()
  })
}

/** 气泡里的附件块整体重画：新补的那格要立刻变成缩略图，不用等重新拉消息 */
function repaintAttachBlock(node, list) {
  const old = node.querySelector('.msg-attach')
  if (!old) return
  old.replaceWith(buildAttachBlock(list))
}

/**
 * 附件原件丢了：用新选的这批文件把缺的几格补上，改的是待发那条的 payload 与 meta
 * 两处 —— 气泡照着 meta 画，补发照着 payload 传，少改一处就会出现"看着有图、发出去没图"。
 */
async function repickPendingAttach(sid, cid, node) {
  const files = await pickFilesTemp()
  if (!files.length) return false
  const rows = await pendingRows(sid)
  const row = rows.find((r) => r && r.cid === cid)
  if (!row) return false
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {}
  const list = Array.isArray(payload.attachments) ? payload.attachments : []
  let next = 0
  for (const a of list) {
    if (!a || a.workspaceFileId) continue
    if (await attachBlobOf(a)) continue
    const file = files[next++]
    if (!file) break
    a.localId = attachLocalId()
    a.name = file.name || 'file'
    a.size = Number(file.size) || 0
    a.type = file.type || 'application/octet-stream'
    a.isImage = /^image\//i.test(a.type)
    a.fingerprint = fingerprintOf(file)
    a.offline = true
    await attachBlobPut(a.localId, file)
  }
  if (!next) {
    toast('这次选的文件没用上：缺的那几格已经补好了')
    return false
  }
  row.payload = { ...payload, attachments: list }
  row.meta = { ...(row.meta && typeof row.meta === 'object' ? row.meta : {}), attachments: list.map(attachSlim) }
  await pendingSave(sid, rows)
  repaintAttachBlock(node, list.map((a) => ({ ...a, previewUrl: '' })))
  toast('补上了，接着发')
  await retryPending(sid, cid)
  return true
}

/** 改完再发：收回来，原文回填输入框，光标落末尾 */
async function editPending(sid, cid, node) {
  if (!sid || !cid) return false
  const row = (await pendingRows(sid)).find((r) => r && r.cid === cid)
  const text = String(row?.text ?? (node ? messageTextOf(node) : '') ?? '')
  if (!(await withdrawPending(sid, cid))) return false
  composerWrite(text, text.length)
  $('input').focus()
  return true
}

/* ══════════════════════════════ 审批卡（B3：手机上直接批）
   服务端把待审批落在 approvals 表里，刷新、重启、换设备都能拉回来：
   打开会话先 GET 一次（restoreApprovals），实时回合里靠 SSE 的 approval 事件补一条。
   电脑接管（toolId=computer-control）不在手机上批，仍提示回桌面端。 */

const APPR = { sid: '', items: [], busy: '', timer: 0 }

function approvalDeadline(expiresAt) {
  const ms = Number(expiresAt || 0)
  if (!ms) return ''
  const d = new Date(ms)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return `${hm} 前有效`
}

/** 审批有结论就把会话上那枚「待确认」收掉：卡片已经写着「继续执行」，
    列表还挂着「等你一句话」是自相矛盾的。真实任务状态随后由服务端刷新纠正。 */
function settleWaitingBadge(sessionId) {
  const sid = sessionId || APPR.sid || S.sessionId
  const s = S.sessions.find((x) => x.id === sid)
  if (!s || s.workTask?.status !== 'waiting_approval') return
  s.workTask = { ...s.workTask, status: S.liveIds.has(s.id) ? 'running' : 'partial' }
  renderSessions()
}

/** 卡片底部那行小字：能自动允许的给倒计时，不可逆的给失效时刻 */
function paintApprovalAuto(card, a) {
  const el = card.querySelector('[data-auto]')
  if (!el) return
  const at = Number(a.autoAllowAt || 0)
  if (!at) {
    const deadline = approvalDeadline(a.expiresAt)
    el.hidden = !deadline
    el.textContent = deadline
    return
  }
  const left = Math.ceil((at - Date.now()) / 1000)
  el.hidden = false
  el.textContent = left > 0 ? `${left} 秒后自动允许` : '已自动允许，继续执行'
  if (left > 0 || a.autoDone) return
  // 到点：服务端那边已经放行，这里只把卡收口，不再假装还能点
  a.autoDone = true
  card.classList.add('is-done')
  card.querySelector('.appr-acts')?.remove()
  const state = card.querySelector('.appr-state')
  if (state) state.hidden = true
  APPR.items = APPR.items.filter((x) => x.id !== a.id)
  if (!APPR.items.length) settleWaitingBadge()
}

function approvalCard(a) {
  const card = document.createElement('div')
  card.className = 'appr'
  card.dataset.approvalId = a.id
  if (a.autoAllowAt) card.dataset.autoAllowAt = String(a.autoAllowAt)
  const toolName = a.toolName || a.toolId || '这个操作'
  const cmd = a.argsSummary ? String(a.argsSummary) : ''
  const allowText = a.risk === 'irreversible' ? '不可逆 · 允许一次' : '允许一次'
  card.innerHTML = `<div class="appr-q">是否允许执行「<b>${esc(toolName)}</b>」？</div>
    ${cmd ? `<pre class="appr-cmd">${esc(cmd)}</pre>` : ''}
    <div class="appr-auto" data-auto hidden></div>
    <div class="appr-acts">
      <button class="appr-btn" type="button" data-appr="rejected">拒绝</button>
      <button class="appr-btn is-allow" type="button" data-appr="approved">${esc(allowText)}</button>
    </div>
    <div class="appr-state" hidden></div>`
  paintApprovalAuto(card, a)
  for (const btn of card.querySelectorAll('[data-appr]')) {
    btn.addEventListener('click', () => decideApproval(a.id, btn.dataset.appr, card))
  }
  return card
}

/** 一秒一次把倒计时走完；没有待审批卡时自己停 */
function tickApprovals() {
  if (!APPR.items.length) { stopApprovalTick(); return }
  const cards = [...document.querySelectorAll('#msgs .appr[data-approval-id]')]
  if (!cards.length) { stopApprovalTick(); return }
  for (const card of cards) {
    const a = APPR.items.find((x) => x.id === card.dataset.approvalId)
    if (a) paintApprovalAuto(card, a)
  }
}

function startApprovalTick() {
  if (APPR.timer) return
  APPR.timer = setInterval(tickApprovals, 1000)
}

function stopApprovalTick() {
  if (!APPR.timer) return
  clearInterval(APPR.timer)
  APPR.timer = 0
}

function paintApprovals() {
  const box = $('msgs')
  let flow = box.querySelector('.appr-flow')
  const items = APPR.items.filter((a) => String(a.toolId || '') !== 'computer-control')
  if (!items.length) {
    flow?.remove()
    stopApprovalTick()
    return
  }
  if (!flow) {
    flow = document.createElement('div')
    flow.className = 'appr-flow'
    box.append(flow)
  }
  flow.innerHTML = ''
  for (const a of items) flow.append(approvalCard(a))
  startApprovalTick()
  scrollBottom()
}

function setApprovals(sessionId, list) {
  APPR.sid = sessionId
  APPR.items = (Array.isArray(list) ? list : []).map((a) => ({ ...a, id: a.approvalId || a.id }))
  paintApprovals()
}

function upsertApproval(a) {
  if (!a || !a.id) return
  if (String(a.toolId || '') === 'computer-control') return
  // 别的端点过了，或服务端到点自动允许了：这张卡立刻收口，不再留可点的按钮
  if (a.status && a.status !== 'pending') {
    const card = document.querySelector(`.appr[data-approval-id="${a.id}"]`)
    if (card) {
      card.classList.add('is-done')
      card.querySelector('.appr-acts')?.remove()
      const auto = card.querySelector('[data-auto]')
      if (auto) auto.hidden = true
      const state = card.querySelector('.appr-state')
      if (state) {
        state.hidden = false
        state.textContent = a.status === 'approved'
          ? (String(a.reason || '').includes('自动') ? '已自动允许，继续执行' : '已允许，继续执行')
          : a.status === 'rejected' ? '已拒绝，不会执行' : '审批已失效'
      }
    }
    APPR.items = APPR.items.filter((x) => x.id !== a.id)
    if (!APPR.items.length) settleWaitingBadge(APPR.sid)
    return
  }
  const at = APPR.items.findIndex((x) => x.id === a.id)
  if (at >= 0) APPR.items[at] = { ...APPR.items[at], ...a }
  else APPR.items.push({ ...a })
  paintApprovals()
}

async function decideApproval(id, decision, card) {
  if (APPR.busy) return
  APPR.busy = id
  const state = card.querySelector('.appr-state')
  const buttons = [...card.querySelectorAll('[data-appr]')]
  for (const b of buttons) b.disabled = true
  state.hidden = false
  state.textContent = decision === 'approved' ? '正在确认…' : '正在拒绝…'
  try {
    const data = await api(`/api/chat/tool-approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision,
        reason: decision === 'approved' ? '手机端逐条确认' : '手机端拒绝',
      }),
    })
    card.classList.add('is-done')
    card.querySelector('.appr-acts')?.remove()
    state.textContent = data?.orphaned
      ? '审批已记录，但原回合已经中断，这次操作没有执行'
      : (decision === 'approved' ? '已允许，继续执行' : '已拒绝，不会执行')
    toast(decision === 'approved' ? '已允许' : '已拒绝')
    // 只从待审批里摘掉，不重画：这张卡留在原地收口，下次进会话按服务端现状再来
    APPR.items = APPR.items.filter((x) => x.id !== id)
    if (!APPR.items.length) settleWaitingBadge(APPR.sid)
  } catch (err) {
    state.textContent = err?.message || '审批没成功'
    for (const b of buttons) b.disabled = false
    toast(err?.message || '审批没成功', { top: true })
  } finally {
    APPR.busy = ''
  }
}

async function restoreApprovals(sessionId) {
  setApprovals(sessionId, [])
  if (!sessionId) return
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/tool-approvals`)
    if (APPR.sid !== sessionId) return
    setApprovals(sessionId, data?.approvals || [])
  } catch {
    // 拉不到就不摆卡：审批仍可从控制台处理，别用一条错误把会话搞脏
  }
}

function showTurnError(message, turn) {
  // §298 这一轮已经不在屏上了：错误卡不往别人的会话里插
  if (!liveOwns(turn)) return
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

async function resumeIfRunning(sessionId, opts = {}) {
  if (S.attachPending) return
  // 已经接在这一轮的轮询上：后面每来一条增量事件都重查一遍，只会把同一段文字重复画
  if (sessionId === S.sessionId && S.streaming && S.remoteRunId) return
  S.attachPending = true
  let runs = []
  try {
    runs = await loadActiveRuns()
  } finally {
    S.attachPending = false
  }
  const mine = runs.find((r) => r.sessionId === sessionId)
  if (!mine) {
    // 另一端的回合已经跑完（事件比追问快）：只有事件流来的调用才重拉历史，
    // 否则 loadMessages → resumeIfRunning → loadMessages 会无限递归。
    S.remoteRunId = null
    if (opts.reloadIfDone && sessionId === S.sessionId) await loadMessages(sessionId)
    return
  }
  // 本轮跑在服务端，不在当前页面的 POST 流里：停止键要取消 runId，而不是 abort 本地 fetch。
  S.remoteRunId = mine.runId || null
  /* §298 接管这一轮时同样要拿票据：轮询是每秒一枪，期间人可能已经切到别的会话，
     没有这张票据，快照就会一遍遍画进别人的屏 */
  const turn = newLiveTurn(sessionId)
  // 轮在服务端跑：停止走 runId 那条路，不是 abort 本地 fetch
  turn.remote = true
  liveTurn = turn
  // §231 快照是整段搬过来的：接之前贴底，接完就把视图带到底，
  // 否则一进会话看到的是自己那句"今天那些人班"，回复在屏幕外（§231 起因）
  const stick = atBottom(240)
  setLiveText(mine.text || '', turn)
  setLiveMeta(mine.modelName || '', turn)
  // 快照里带着这条时间线的完整副本：切回 App 也能看到思考与工具
  syncLiveTimeline(mine.timeline, mine.toolCalls, turn)
  if (stick) scrollBottom(true)
  S.streaming = true
  syncSend()
  clearInterval(S.pollTimer)
  S.pollTimer = setInterval(async () => {
    // 人已经不在这一轮上（切走或另起了一轮）：停掉轮询，别再把快照画到别的会话里
    if (!liveOwns(turn)) {
      clearInterval(S.pollTimer)
      S.pollTimer = 0
      return
    }
    const now = await loadActiveRuns()
    if (!liveOwns(turn)) {
      clearInterval(S.pollTimer)
      S.pollTimer = 0
      // 这一轮跑完了、而人正看着这条会话：把落库的完整一轮拉上来
      if (!now.find((r) => r.sessionId === sessionId) && sessionId === S.sessionId) await loadMessages(sessionId)
      return
    }
    const cur = now.find((r) => r.sessionId === sessionId)
    if (!cur) {
      clearInterval(S.pollTimer)
      S.pollTimer = 0
      S.streaming = false
      S.remoteRunId = null
      if (liveTurn === turn) liveTurn = null
      syncSend()
      await loadMessages(sessionId)
      loadSessions()
      return
    }
    S.remoteRunId = cur.runId || null
    const stick = atBottom(240)
    setLiveText(cur.text || '', turn)
    setLiveMeta(cur.modelName || '', turn)
    syncLiveTimeline(cur.timeline, cur.toolCalls, turn)
    if (stick) scrollBottom(true)
  }, 1200)
}

/* ══════════════════════════════ 我的 */

/* 头像：钉钉同步过来的员工在 users.avatar 里本来就有图，服务端也已代理成 /api/me/avatar。
   <img src> 带不了 Authorization，所以 fetch 成 blob 再显示；取不到就退回姓名首字。 */
let avatarCache = { key: '', url: '', at: 0 }
const AVATAR_TTL = 6 * 60 * 60 * 1000

/* 我的页那张和抽屉底部那张是同一枚头像，所以只有这一条取图路径：
   名字换了先摆首字，钉钉那头有图再盖上去，两处共用一份缓存。 */
async function paintAvatar(host, name) {
  if (!host) return
  const label = String(name || '').trim()
  if (host.dataset.avName !== label) {
    host.textContent = label.slice(0, 1).toUpperCase()
    host.classList.remove('has-img')
    host.dataset.avName = label
    delete host.dataset.avTried
  }
  const key = `${API_BASE}|${getToken().slice(-24)}|${label}`
  const show = (url) => {
    // 图是异步回来的：这中间人换了就别往新名字上贴旧图
    if (host.dataset.avName !== label) return
    let img = host.querySelector('img')
    if (!img) {
      host.textContent = ''
      img = document.createElement('img')
      img.alt = ''
      host.append(img)
    }
    img.src = url
    host.classList.add('has-img')
  }
  if (avatarCache.key === key && avatarCache.url && Date.now() - avatarCache.at < AVATAR_TTL) {
    show(avatarCache.url)
    return
  }
  // 抽屉每次重画都会走这里：这一趟已经问过、没图，就别反复打同一个接口
  if (host.dataset.avTried === key) return
  host.dataset.avTried = key
  try {
    const res = await fetch(withAs('/api/me/avatar'), { headers: authHeaders(), cache: 'no-store' })
    if (!res.ok) return
    const blob = await res.blob()
    if (!/^image\//.test(blob.type)) return
    if (avatarCache.url) URL.revokeObjectURL(avatarCache.url)
    const url = URL.createObjectURL(blob)
    avatarCache = { key, url, at: Date.now() }
    delete host.dataset.avTried
    show(url)
  } catch { /* 取不到就留姓名首字 */ }
}

function loadAvatar(name) { return paintAvatar($('me-avatar'), name) }

/* ── 正文字号（我 → 字体大小） ──
   只动消息正文和正文标题，界面骨架（页头、列表、胶囊、输入框）一律不跟着缩放：
   那圈字号是有行高和触控尺寸撑着的，放大一档就会挤。 */
const MSG_FS_KEY = 'eab.msgfs'
const MSG_FS = [
  { key: 'std', label: '标准', px: 17 },
  { key: 'lg', label: '大', px: 18.5 },
  { key: 'xl', label: '特大', px: 20 },
]

function msgFsNow() {
  let raw = ''
  try { raw = localStorage.getItem(MSG_FS_KEY) || '' } catch { raw = '' }
  return MSG_FS.find((f) => f.key === raw) || MSG_FS[0]
}

function applyMsgFs() {
  const hit = msgFsNow()
  document.documentElement.style.setProperty('--fs-msg', `${hit.px}px`)
  return hit
}

function setMsgFs(key) {
  if (!MSG_FS.some((f) => f.key === key)) return
  try { localStorage.setItem(MSG_FS_KEY, key) } catch { /* 隐私模式忽略 */ }
  applyMsgFs()
}

function msgFsSheet() {
  const now = msgFsNow()
  const items = MSG_FS.map((f) => ({
    label: f.key === now.key ? `${f.label} · 当前` : f.label,
    onClick: () => { setMsgFs(f.key); renderMe() },
  }))
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
}

function renderMe() {
  const person = getPerson()
  const name = person?.name || '当前成员'
  $('me-name').textContent = name
  /* 账号卡只写人和身份，不写服务地址（地址在「连接诊断」里看） */
  $('me-identity').textContent = person?.companyName || 'EAB 工作台'
  void paintAvatar($('me-avatar'), name)
  const box = $('me-groups')
  box.innerHTML = ''
  // 版本号是最后一行异步值：先占一格，别让页脚一会儿有字一会儿没有
  const verEl = $('me-version')
  if (verEl) verEl.innerHTML = SK_INLINE

  /* 收纳：以前 6 行平铺，扫一眼不知道该点哪个。现在按「工作区 / 账号 / 这台手机」分组，
     每组一张卡；组里只留真要用的东西，「关于」这种点了只弹一句 toast 的入口删掉。 */
  const group = (cap) => {
    if (cap) {
      const h = document.createElement('p')
      h.className = 'grp-cap'
      h.textContent = cap
      box.append(h)
    }
    const wrap = document.createElement('div')
    wrap.className = 'rows'
    box.append(wrap)
    return wrap
  }

  const add = (parent, label, value, onClick, opts = {}) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'row' + (opts.danger ? ' danger' : '')
    if (opts.hidden) btn.hidden = true
    const l = document.createElement('span')
    l.className = 'row-label'
    l.textContent = label
    btn.append(l)
    let v = null
    if (value !== undefined) {
      v = document.createElement('span')
      v.className = 'row-value'
      v.textContent = value
      btn.append(v)
    }
    const chev = document.createElement('span')
    chev.className = 'row-chev'
    chev.textContent = '›'
    btn.append(chev)
    btn.addEventListener('click', onClick)
    parent.append(btn)
    return { btn, value: v }
  }

  const work = group('工作区')
  const spaceRow = add(work, '云空间', '', () => openSpace())
  // 归档是"收起来"的去处，和云空间一样属于工作区；右边只写个数，点进去才是列表
  const archivedRow = add(work, '已归档', '', () => openArchived())
  if (archivedRow.value) { archivedRow.value.id = 'row-archived-value'; archivedRow.value.textContent = S.archived.length ? `${S.archived.length} 个` : '' }
  // 分享出去的链接是 bearer，得有一处能看见、能停；数量跟归档一样只写个数
  const sharesRow = add(work, '分享记录', '', () => void openShares())
  // 长按消息里「收藏」的落点：条数直接写在这行，点进去看是哪几条
  const savedRow = add(work, '收藏', savedAll().length ? `${savedAll().length} 条` : '', () => openSavedPage())
  if (sharesRow.value) sharesRow.value.id = 'row-shares-value'
  void loadShares()
  // 朗读音色属于"怎么念给我听"，跟云空间一样是随手要改的设置，放同一组
  const voiceRow = add(work, '朗读与声音', '', () => openVoice())
  // 通知属于"什么情况下叫我"，和朗读一样是随手改的设置
  const noticeRow = add(work, '通知', '', () => openNotice())
  // 外观：跟随系统 / 浅色 / 深色。深色下插件页也跟着走（票据带 theme，见 §160）
  add(work, '外观', themeLabel(), () => themeSheet())
  // 正文字号：手机上字大一点是刚需，但它只影响消息正文，界面不改
  add(work, '字体大小', msgFsNow().label, () => msgFsSheet())
  // 这两行的值都要走网络：先占住数值那一格，值回来原地换字，标签不会跟着挪
  if (spaceRow.value) spaceRow.value.innerHTML = SK_INLINE
  if (voiceRow.value) voiceRow.value.innerHTML = SK_INLINE
  // 通知这一行只写开/关：免打扰时段在二级页里，列表页放两段状态会挤
  if (noticeRow.value) noticeRow.value.textContent = NOTICE.on ? '开' : '关'
  void syncNoticePerm().then((perm) => {
    if (noticeRow.value && NOTICE_PERM !== 'granted') noticeRow.value.textContent = '未授权'
    else if (noticeRow.value && !NOTICE.on) noticeRow.value.textContent = '关'
  })
  // 「输入诊断」「光标修补」是调试期用来分辨问题出在哪个包上的，不进正式版：
  // 光标修补从 2026-12 起就是常开行为（见 loadImeFix），不再提供关闭入口。
  // 真机排障看现场，不靠猜：一页列全本机现状，右上角一次复制带走
  add(work, '本机诊断', '', () => { void openDiag() })

  // 进「我的」顺手问一下文件数，云空间那行给个实数，不写"查看"这种废话
  void (async () => {
    try {
      const list = await api('/api/workspace/files')
      // 整块工作区都算云空间，.gitkeep 只是空目录占位不算文件
      const items = (list?.items || []).filter((f) => f && f.exists !== false && f.relPath && !String(f.relPath).endsWith('/.gitkeep'))
      if (spaceRow.value) spaceRow.value.textContent = items.length ? `${items.length} 个` : '空'
    } catch { /* 拿不到就不显示数量 */ if (spaceRow.value) spaceRow.value.textContent = '' }
  })()

  // 音色那行直接写当前方案名，用户不用点进去才知道现在用的哪个声音
  void (async () => {
    try {
      const view = await api('/api/me/voice')
      const active = (view?.voices || []).find((item) => item?.active)
      if (voiceRow.value) voiceRow.value.textContent = active?.name || '系统默认'
    } catch { /* 拿不到就留空 */ if (voiceRow.value) voiceRow.value.textContent = '' }
  })()

  const account = group('账号')
  // 只在原生壳里出现：浏览器打开时没有"换地址"这回事
  add(account, '服务环境', '', () => {
    location.href = 'https://localhost/index.html?manage=1'
  }, { hidden: !inShell() })
  // 钉钉同步来的员工没有 App 密码，这里就是补密码的入口
  add(account, '登录密码', S.pwConfigured ? '已设置' : '未设置', () => openPasswordScreen())

  // 不再提供"清除本地缓存"：它会把登录凭据和服务地址一起清掉，
  // 用户点一次就得重新授权，属于挖坑按钮。要换手机/换服务走上面的「服务环境」。

  add(account, '退出登录', '', () => {
    openSheet([
      {
        label: '退出这台手机',
        danger: true,
        onClick: async () => {
          try { await api('/api/auth/logout', { method: 'POST' }) } catch { /* 服务端失败也要清本地 */ }
          // 10 分钟内不再按设备自动补登，否则用户退不出去
          try { localStorage.setItem('eab.shell.dtSkip', String(Date.now() + 10 * 60 * 1000)) } catch { /* ignore */ }
          forgetIdentity('已退出，重新用钉钉或接力码登录')
        },
      },
      { label: '取消', cancel: true, onClick: () => {} },
    ])
  }, { danger: true })

  // 网页版跟着服务端发版，没有"升级 App"这件事：整组只在原生壳里建
  if (inShell()) {
    const device = group('这台手机')
    uptRowEl = add(device, '检查更新', uptValueText(), () => { checkAppUpdate({ silent: false }) }).btn
    // B5：这台手机能守门才给开关（没设锁屏就没有可验的东西，给了也是假的）
    if (lockSupported()) add(device, '启动需解锁', lockPref() ? '开' : '关', () => lockSheet())
  } else {
    uptRowEl = null
  }

  loadVersion()
}

/* ══════════════════════════════ 云空间（工作区目录）

   云空间直接映射工作区真实目录：SPACE.path 是当前所在目录（'' 为根），
   列表把这一层的 relPath 拆成「子文件夹 + 直属文件」，口径与桌面端
   CloudPage 的目录派生一致：.gitkeep 只用来让空目录露头，不计入文件数。 */

const SPACE = { items: [], loading: false, loadedAt: 0, path: '', percent: 0, usedBytes: 0, totalBytes: 0 }

function spaceSizeText(bytes) {
  return humanSize(Number(bytes) || 0)
}

function spaceTitleOf(item) {
  return prettyName(item.name || String(item.relPath || '').split('/').pop() || '文件')
}

/** 服务端给毫秒时间戳、Mock 给 ISO 串，两种都归一到毫秒 */
function spaceTimeOf(value) {
  const n = typeof value === 'number' ? value : Date.parse(String(value || ''))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 行里那一小段时间：MM-DD HH:mm，取不到就留空 */
function spaceWhen(value) {
  const ms = spaceTimeOf(value)
  if (!ms) return ''
  const d = new Date(ms)
  const p = (v) => String(v).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 配额要按 GB 说话：2 GB 写成「2048.0 MB」没法看 */
function spaceQuotaSize(bytes) {
  const v = Number(bytes) || 0
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`
  return humanSize(v)
}

/** 配额行：细进度条 + 「已用 / 总量」，90% 以上转警示色 */
function renderSpaceQuota() {
  const box = $('space-quota')
  if (!box) return
  const used = Number(SPACE.usedBytes) || 0
  const total = Number(SPACE.totalBytes) || 0
  if (!total) { box.hidden = true; return }
  const ratio = Math.max(0, Math.min(1, used / total))
  const percent = Math.round(ratio * 1000) / 10
  $('space-quota-fill').style.width = `${used > 0 ? Math.max(percent, 1) : 0}%`
  $('space-quota-text').textContent = `${spaceQuotaSize(used)} / ${spaceQuotaSize(total)}`
  box.classList.toggle('is-warn', percent >= 90)
  $('space-quota-track').setAttribute('aria-valuenow', String(percent))
  box.hidden = false
}

function spaceParentOf(path) {
  const at = String(path || '').lastIndexOf('/')
  return at < 0 ? '' : String(path).slice(0, at)
}

/* 当前层要显示的东西：按前缀聚合子文件夹，剩下的才是直属文件 */
function spaceEntries() {
  const prefix = SPACE.path ? `${SPACE.path}/` : ''
  const folders = new Map()
  const files = []
  for (const item of SPACE.items) {
    const rel = String(item.relPath || '')
    if (!rel.startsWith(prefix)) continue
    const rest = rel.slice(prefix.length)
    if (!rest) continue
    const cut = rest.indexOf('/')
    if (cut < 0) {
      if (rest === '.gitkeep') continue
      files.push(item)
      continue
    }
    const name = rest.slice(0, cut)
    const path = prefix + name
    let node = folders.get(path)
    if (!node) {
      node = { name, path, count: 0, updatedAt: 0, shared: true }
      folders.set(path, node)
    }
    if (!rest.endsWith('/.gitkeep')) node.count += 1
    const when = spaceTimeOf(item.updatedAt)
    if (when > node.updatedAt) node.updatedAt = when
    node.shared = node.shared && Boolean(item.shared)
  }
  const list = [...folders.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  files.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return { folders: list, files }
}

async function openSpace() {
  // 从「我的」进来永远落在根目录，不把上次停留的深层路径当入口
  SPACE.path = ''
  showScreen('space')
  // 第一次进来没有旧数据：先铺骨架占住版式，别先闪一下"还没有文件"
  if (!SPACE.items.length) {
    $('space-list').innerHTML = skeletonSpaceRows(5)
    $('space-empty').hidden = true
    $('space-crumb').hidden = true
  }
  await loadSpace()
}

async function loadSpace() {
  if (SPACE.loading) return
  SPACE.loading = true
  try {
    const list = await api('/api/workspace/files')
    SPACE.items = (list?.items || []).filter((f) => f && f.exists !== false && f.relPath)
    SPACE.loadedAt = Date.now()
    SPACE.percent = 0
    try {
      const quota = await api('/api/workspace/quota')
      const mine = quota?.user || quota || {}
      SPACE.usedBytes = Number(mine.used ?? mine.usedBytes ?? 0) || 0
      SPACE.totalBytes = Number(mine.limitBytes ?? mine.limit ?? 0) || 0
      SPACE.percent = Number(quota?.percent ?? mine.percent) || 0
    } catch { /* 配额拿不到不影响列表 */ }
    renderSpace()
    renderSpaceQuota()
  } catch (err) {
    // 骨架不能留着骗人：取失败就退回空版式，刷新键还在头上
    if (!SPACE.items.length) $('space-list').innerHTML = ''
    toast(err.message || '云空间加载失败')
  } finally {
    SPACE.loading = false
  }
}

/* 进/出文件夹只换当前层，不重新拉接口：目录树都在同一次 items 里 */
function openSpaceFolder(path) {
  SPACE.path = String(path || '')
  const scroller = $('space-scroll')
  if (scroller) scroller.scrollTop = 0
  renderSpace()
}

function spaceOpenUp() {
  if (!SPACE.path) return false
  openSpaceFolder(spaceParentOf(SPACE.path))
  return true
}

function renderSpaceCrumb() {
  const nav = $('space-crumb')
  const track = $('space-crumb-track')
  track.innerHTML = ''
  const segs = SPACE.path ? SPACE.path.split('/').filter(Boolean) : []
  nav.hidden = !segs.length
  if (!segs.length) return
  const jumps = [{ label: '云空间', path: '' }]
  let acc = ''
  for (const seg of segs) {
    acc = acc ? `${acc}/${seg}` : seg
    jumps.push({ label: seg, path: acc })
  }
  jumps.forEach((node, index) => {
    if (index) {
      const sep = document.createElement('span')
      sep.className = 'sp-crumb-sep'
      sep.textContent = '/'
      track.append(sep)
    }
    const last = index === jumps.length - 1
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sp-crumb-node' + (last ? ' is-now' : '')
    btn.textContent = node.label
    btn.dataset.path = node.path
    if (last) {
      btn.setAttribute('aria-current', 'page')
    } else {
      btn.addEventListener('click', () => openSpaceFolder(node.path))
    }
    track.append(btn)
  })
  // 路径比屏宽时停在最末一级
  track.scrollLeft = track.scrollWidth
}

function renderSpace() {
  const box = $('space-list')
  box.innerHTML = ''
  const { folders, files } = spaceEntries()

  renderSpaceCrumb()

  const empty = !folders.length && !files.length
  $('space-empty').hidden = !empty
  if (empty) {
    const deep = Boolean(SPACE.path)
    $('space-empty-t').textContent = deep ? '这个文件夹是空的' : '还没有文件'
    // 手机端不写引导话术：空文件夹只留结论，根目录那句是原有的入口提示
    $('space-empty-s').hidden = deep
    if (!deep) $('space-empty-s').textContent = '在对话里发一张图或一个文件，就会存到这里'
    return
  }

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const folder of folders) {
    const row = document.createElement('div')
    row.className = 'sp-row is-dir'
    row.dataset.path = folder.path

    const ico = document.createElement('span')
    ico.className = 'sp-ico is-dir'
    ico.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h4l2 2.5h7A1.5 1.5 0 0 1 20 10v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17V7.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'
    row.append(ico)

    const main = document.createElement('span')
    main.className = 'sp-main'
    const t = document.createElement('span')
    t.className = 'sp-name'
    t.textContent = folder.name
    const s = document.createElement('span')
    s.className = 'sp-meta'
    const when = spaceWhen(folder.updatedAt)
    s.textContent = [`${folder.count} 个文件`, when, folder.shared ? '共享' : ''].filter(Boolean).join(' · ')
    main.append(t, s)
    row.append(main)

    const go = document.createElement('span')
    go.className = 'sp-go'
    go.setAttribute('aria-hidden', 'true')
    go.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    row.append(go)

    row.addEventListener('click', () => openSpaceFolder(folder.path))
    // 点行是进目录；重命名/删除放长按，行上不再多一颗「⋯」
    bindLongPress(row, () => openSpaceFolderActions(folder))
    wrap.append(row)
  }

  for (const item of files) {
    const row = document.createElement('div')
    row.className = 'sp-row'
    row.dataset.id = item.id

    const ico = document.createElement('span')
    ico.className = 'sp-ico' + (isImageAttach({ workspaceMime: item.mime, workspaceName: item.name }) ? ' is-img' : '')
    ico.textContent = extOf(item.name || item.relPath)
    row.append(ico)

    const main = document.createElement('span')
    main.className = 'sp-main'
    const t = document.createElement('span')
    t.className = 'sp-name'
    t.textContent = spaceTitleOf(item)
    const s = document.createElement('span')
    s.className = 'sp-meta'
    const when = spaceWhen(item.updatedAt)
    s.textContent = [spaceSizeText(item.size), when, item.shared ? '共享' : ''].filter(Boolean).join(' · ')
    main.append(t, s)
    row.append(main)

    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'sp-more'
    more.setAttribute('aria-label', `操作 ${spaceTitleOf(item)}`)
    more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg>'
    more.addEventListener('click', (e) => { e.stopPropagation(); openSpaceActions(item) })
    row.append(more)

    // 点行直接看内容，「⋯」才是操作：先看再决定怎么处理，比先弹菜单少一步
    row.addEventListener('click', () => openView(item))
    wrap.append(row)
  }
}

/** 文件夹只有两件事：改名、整个删掉（连带里面的文件） */
function openSpaceFolderActions(folder) {
  openSheet([
    { label: '重命名', onClick: () => openRename({ kind: 'folder', name: folder.name, path: folder.path }) },
    { label: '删除', danger: true, onClick: () => confirmDeleteSpaceFolder(folder) },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

function confirmDeleteSpaceFolder(folder) {
  const count = Number(folder.count) || 0
  openSheet([
    {
      label: count ? `删除文件夹和里面 ${count} 个文件` : '删除文件夹',
      danger: true,
      onClick: async () => {
        try {
          await api('/api/workspace/folders', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: folder.path }),
          })
          // 本地直接摘掉整棵子树，不必等下一次刷新
          const prefix = `${folder.path}/`
          SPACE.items = SPACE.items.filter((f) => String(f.relPath || '') !== folder.path && !String(f.relPath || '').startsWith(prefix))
          renderSpace()
          toast('已删除文件夹')
        } catch (err) {
          toast(err.message || '删除失败')
        }
      },
    },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

function openSpaceActions(item) {
  const isImage = isImageAttach({ workspaceMime: item.mime, workspaceName: item.name })
  const items = []
  items.push({ label: '预览', onClick: () => openView(item) })
  if (isImage) items.push({ label: '看大图', onClick: () => void previewSpaceImage(item) })
  items.push({ label: '重命名', onClick: () => openRename(item) })
  items.push({ label: '删除', danger: true, onClick: () => confirmDeleteSpace(item) })
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
}

async function previewSpaceImage(item) {
  try {
    const url = await previewUrlOf(item.id)
    const img = $('img-viewer-img')
    img.src = url
    $('img-viewer').hidden = false
  } catch {
    toast('这张图打不开了')
  }
}

/* ═══════════════════════ 文件预览页 ═══════════════════════
   原本云空间点一行只能看图片，其余文件连"它长什么样"都不知道。手机上不该这样：
   图直接看、Office 用服务端的原生解析摊成段落/表格/页、文本直接显示，
   PDF 和老二进制 Office 这类 WebView 画不了的，交给系统应用——但要先能把它拿到手。 */

const VIEW = { item: null, kind: '', seq: 0, from: '' }
const NATIVE_OFFICE_EXTS = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'pptx', 'pptm', 'potx'])
const TEXT_VIEW_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'log', 'yml', 'yaml', 'xml',
  'html', 'htm', 'js', 'mjs', 'ts', 'css', 'sql', 'ini', 'conf', 'sh', 'ps1', 'py', 'java',
])
const TEXT_VIEW_MAX = 2 * 1024 * 1024

function viewExtOf(item) {
  const name = String(item?.name || item?.relPath || '')
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function viewKindOf(item) {
  if (isImageAttach({ workspaceMime: item?.mime, workspaceName: item?.name })) return 'image'
  const ext = viewExtOf(item)
  if (NATIVE_OFFICE_EXTS.has(ext)) return ext.startsWith('xls') ? 'xlsx' : ext.startsWith('ppt') || ext.startsWith('pot') ? 'pptx' : 'docx'
  if (ext === 'pdf') return 'pdf'
  if (TEXT_VIEW_EXTS.has(ext)) return 'text'
  return 'other'
}

function viewMetaLine(item) {
  const when = String(item?.updatedAt || '').slice(0, 16).replace('T', ' ')
  return [spaceSizeText(item?.size), when].filter(Boolean).join(' · ')
}

/* ═══════════════════════ 项目（B4：只读） ═══════════════════════
   手机上只有云项目：项目列表 → 目录 → 文本文件，三级都是只读。
   本地目录项目绑的是那台电脑的磁盘，手机端连不上设备就没有意义，不上这一页。 */

const PROJ = { list: [], loaded: false, loading: false, cur: null, path: '', files: [], seq: 0 }

async function openProjects() {
  showScreen('project')
  if (!PROJ.loaded) {
    $('project-list').innerHTML = skeletonSpaceRows(3)
    $('project-empty').hidden = true
  }
  await loadProjects()
}

async function loadProjects() {
  if (PROJ.loading) return
  PROJ.loading = true
  try {
    const data = await api('/api/local-projects?origin=cloud')
    const list = (data?.projects || []).filter((p) => p && p.id && String(p.origin || 'cloud') === 'cloud')
    PROJ.list = list
    PROJ.loaded = true
    S.projects.cloud = list
    renderProjects()
  } catch (err) {
    if (!PROJ.list.length) $('project-list').innerHTML = ''
    toast(err.message || '项目没取到')
  } finally {
    PROJ.loading = false
  }
}

function renderProjects() {
  const box = $('project-list')
  box.innerHTML = ''
  $('project-empty').hidden = PROJ.list.length > 0
  if (!PROJ.list.length) return

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const p of PROJ.list) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'sp-row'
    row.dataset.id = p.id

    const ico = document.createElement('span')
    ico.className = 'sp-ico is-img'
    ico.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h8A1.5 1.5 0 0 1 20.5 10v7A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17V7.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'
    row.append(ico)

    const main = document.createElement('span')
    main.className = 'sp-main'
    const t = document.createElement('span')
    t.className = 'sp-name'
    t.textContent = p.name || '项目'
    const s = document.createElement('span')
    s.className = 'sp-meta'
    s.textContent = [Number(p.fileCount) || 0 ? `${Number(p.fileCount)} 个文件` : '', humanSize(p.fileBytes)].filter(Boolean).join(' · ')
    main.append(t, s)
    row.append(main)

    row.addEventListener('click', () => void openProject(p))
    wrap.append(row)
  }
}

async function openProject(p) {
  if (!p || !p.id) return
  PROJ.cur = p
  PROJ.path = ''
  PROJ.files = []
  $('proj-title').textContent = p.name || '项目'
  $('proj-sub').textContent = ''
  $('proj-list').innerHTML = skeletonSpaceRows(4)
  showScreen('proj')
  await loadProjectFiles('')
}

async function loadProjectFiles(path) {
  if (!PROJ.cur) return
  const seq = ++PROJ.seq
  const dir = String(path || '').replace(/^\/+/, '')
  try {
    // depth=0：只要这一层，子目录等点进去再拉
    const data = await api(`/api/local-projects/${encodeURIComponent(PROJ.cur.id)}/files?path=${encodeURIComponent(dir)}&depth=0`)
    if (seq !== PROJ.seq) return
    PROJ.path = dir
    PROJ.files = (data?.entries || []).filter((e) => e && e.name && (e.type === 'dir' || e.type === 'file'))
    $('proj-sub').textContent = dir || '根目录'
    renderProjFiles()
  } catch (err) {
    if (seq !== PROJ.seq) return
    $('proj-sub').textContent = ''
    if (!PROJ.files.length) $('proj-list').innerHTML = ''
    toast(err.message || '文件列表没取到')
  }
}

function renderProjFiles() {
  const box = $('proj-list')
  box.innerHTML = ''
  if (!PROJ.files.length) {
    const note = document.createElement('p')
    note.className = 'pj-note'
    note.textContent = '空文件夹'
    box.append(note)
    return
  }

  const wrap = document.createElement('div')
  wrap.className = 'rows'
  box.append(wrap)

  for (const e of PROJ.files) {
    const isDir = e.type === 'dir'
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'sp-row'
    row.dataset.path = e.path || e.name

    const ico = document.createElement('span')
    if (isDir) {
      ico.className = 'sp-ico is-img'
      ico.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h8A1.5 1.5 0 0 1 20.5 10v7A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17V7.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>'
    } else {
      ico.className = 'sp-ico'
      ico.textContent = extOf(e.name) || 'FILE'
    }
    row.append(ico)

    const main = document.createElement('span')
    main.className = 'sp-main'
    const t = document.createElement('span')
    t.className = 'sp-name'
    t.textContent = e.name
    const s = document.createElement('span')
    s.className = 'sp-meta'
    if (isDir) {
      s.textContent = '文件夹'
    } else {
      const when = Number(e.updatedAt) ? new Date(Number(e.updatedAt)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
      s.textContent = [humanSize(e.size), when].filter(Boolean).join(' · ')
    }
    main.append(t, s)
    row.append(main)

    if (isDir) {
      const chev = document.createElement('span')
      chev.className = 'sp-chev'
      chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 5.5l6.5 6.5-6.5 6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      row.append(chev)
      row.addEventListener('click', () => void loadProjectFiles(e.path || e.name))
    } else {
      row.addEventListener('click', () => void openProjFile(e))
    }
    wrap.append(row)
  }
}

/* 返回：在子目录里先回上一层，到根了才退回项目列表 */
function projBack() {
  if (!PROJ.cur) { showScreen('project'); return }
  if (!PROJ.path) { showScreen('project'); return }
  const up = PROJ.path.split('/').filter(Boolean).slice(0, -1).join('/')
  $('proj-list').innerHTML = skeletonSpaceRows(3)
  void loadProjectFiles(up)
}

async function openProjFile(entry) {
  const ext = extOf(entry.name).toLowerCase()
  if (ext && !TEXT_VIEW_EXTS.has(ext)) { toast('这种文件去电脑上看'); return }
  if (Number(entry.size) > TEXT_VIEW_MAX) { toast('文件太大，手机上不展开'); return }
  $('pfile-title').textContent = entry.name
  $('pfile-sub').textContent = humanSize(entry.size)
  $('pfile-body').innerHTML = skeletonSpaceRows(4)
  showScreen('pfile')
  try {
    const data = await api(`/api/local-projects/${encodeURIComponent(PROJ.cur.id)}/file?path=${encodeURIComponent(entry.path || entry.name)}`)
    const text = String(data?.text ?? '')
    const head = $('pfile-sub')
    head.textContent = [humanSize(entry.size), data?.truncated ? '后面没展开' : ''].filter(Boolean).join(' · ')
    const body = $('pfile-body')
    if (/^(md|markdown)$/.test(ext)) {
      body.innerHTML = `<div class="pv-doc pj-doc">${formatText(text)}</div>`
    } else {
      body.innerHTML = `<pre class="pv-text pj-pre">${esc(text)}</pre>`
    }
    $('pfile-scroll').scrollTop = 0
  } catch (err) {
    $('pfile-body').innerHTML = ''
    $('pfile-sub').textContent = '打不开'
    toast(err.message || '这个文件没读出来')
  }
}

function openView(item) {
  if (!item || !item.id) return
  // 记下来路：任务详情里点产物，返回该回任务页，而不是甩到云空间
  VIEW.from = document.querySelector('[data-screen]:not([hidden])')?.dataset.screen || ''
  VIEW.item = item
  VIEW.kind = viewKindOf(item)
  VIEW.seq += 1
  const seq = VIEW.seq
  $('view-title').textContent = spaceTitleOf(item)
  $('view-sub').textContent = viewMetaLine(item)
  $('view-body').innerHTML = '<div class="pv-doc"><span class="sk sk-line" style="width:72%"></span><span class="sk sk-line" style="width:92%"></span><span class="sk sk-line" style="width:55%"></span></div>'
  $('view-dock').hidden = false
  $('view-scroll').scrollTop = 0
  showScreen('view')
  void loadView(seq)
}

async function loadView(seq) {
  const item = VIEW.item
  if (!item) return
  const kind = VIEW.kind
  const box = $('view-body')
  try {
    if (kind === 'image') {
      const url = await previewUrlOf(item.id)
      if (seq !== VIEW.seq) return
      const img = document.createElement('img')
      img.className = 'pv-img'
      img.alt = spaceTitleOf(item)
      img.src = url
      img.addEventListener('click', () => openImageViewer(img.src))
      box.replaceChildren(img)
      return
    }
    if (kind === 'text') {
      if (Number(item.size) > TEXT_VIEW_MAX) return viewFallback('文件太大，不在线展开')
      const res = await fetch(withAs(`/api/workspace/files/${encodeURIComponent(item.id)}/download`), {
        headers: authHeaders(),
        cache: 'no-store',
      })
      if (!res.ok) throw new Error(`取文件失败（${res.status}）`)
      const text = await res.text()
      if (seq !== VIEW.seq) return
      const pre = document.createElement('pre')
      pre.className = 'pv-text'
      pre.textContent = text
      box.replaceChildren(pre)
      return
    }
    if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
      const data = await api(`/api/workspace/files/${encodeURIComponent(item.id)}/native-preview`)
      if (seq !== VIEW.seq) return
      renderOfficePreview(box, data)
      return
    }
    viewFallback(kind === 'pdf' ? 'PDF 在手机上看不了，可以分享或用其他应用打开' : '这种文件不在线展开')
  } catch (err) {
    if (seq !== VIEW.seq) return
    viewFallback(err?.message || '打不开这个文件')
  }
}

function viewFallback(text) {
  const box = $('view-body')
  const item = VIEW.item || {}
  const wrap = document.createElement('div')
  wrap.className = 'pv-card'
  const t = document.createElement('p')
  t.className = 'pv-card-t'
  t.textContent = spaceTitleOf(item)
  const s = document.createElement('p')
  s.className = 'pv-card-s'
  s.textContent = text
  wrap.append(t, s)
  box.replaceChildren(wrap)
}

function officePvNote(text) {
  const p = document.createElement('p')
  p.className = 'pv-foot'
  p.textContent = text
  return p
}

function renderOfficePreview(box, data) {
  box.replaceChildren()
  if (!data) { viewFallback('这个文件读不出来'); return }
  if (data.kind === 'docx') {
    const doc = document.createElement('div')
    doc.className = 'pv-doc'
    for (const block of Array.isArray(data.blocks) ? data.blocks : []) {
      if (block?.t === 'table') {
        doc.append(officeTable(block.grid, block.rows, block.columns))
        continue
      }
      const p = document.createElement('p')
      p.className = 'pv-p' + (block?.style === 'h' ? ' is-h' : block?.style === 'quote' ? ' is-quote' : '')
      p.style.paddingLeft = `${Math.min(4, Number(block?.level) || 0) * 14}px`
      p.append(linkifyFragment(block?.text))
      doc.append(p)
    }
    box.append(doc)
    bindContentActions(box)
    if (data.truncated) box.append(officePvNote('后面还有内容，下载后可看全文'))
    return
  }

  if (data.kind === 'xlsx') {
    const sheets = Array.isArray(data.sheets) ? data.sheets : []
    if (!sheets.length) { viewFallback('这个表格是空的'); return }
    const tabs = document.createElement('div')
    tabs.className = 'pv-tabs'
    const host = document.createElement('div')
    const paint = (idx) => {
      for (const [i, b] of [...tabs.children].entries()) b.classList.toggle('is-on', i === idx)
      const sheet = sheets[idx]
      host.replaceChildren(officeTable(sheet.grid.map((row) => row.cells), sheet.grid.length, sheet.columns, sheet.colLabels))
      bindContentActions(host)
      if (sheet.truncated) host.append(officePvNote('只显示前几行，下载后可看全表'))
    }
    sheets.forEach((sheet, idx) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'pv-tab' + (idx === 0 ? ' is-on' : '')
      b.textContent = sheet.name || `表${idx + 1}`
      b.addEventListener('click', () => paint(idx))
      tabs.append(b)
    })
    box.append(tabs, host)
    paint(0)
    return
  }

  const slides = Array.isArray(data.slides) ? data.slides : []
  if (!slides.length) { viewFallback('这份演示没有内容'); return }
  for (const slide of slides) {
    const card = document.createElement('div')
    card.className = 'pv-slide'
    const no = document.createElement('span')
    no.className = 'pv-slide-no'
    no.textContent = `第 ${Number(slide.index) + 1} 页`
    card.append(no)
    for (const line of Array.isArray(slide.paragraphs) ? slide.paragraphs : []) {
      const p = document.createElement('p')
      p.append(linkifyFragment(line))
      card.append(p)
    }
    box.append(card)
  }
  bindContentActions(box)
  if (data.truncated) box.append(officePvNote('后面还有页，下载后可看全'))
}

function officeTable(grid, rows, columns, colLabels) {
  const wrap = document.createElement('div')
  wrap.className = 'pv-tbl-wrap'
  /* 与正文表格同一套：列数递进 --cols，CSS 据此从容器宽度里分列宽。
     网格每行的单元格数可能不齐，按表头与各行里最多的那个算。 */
  const cols = Math.max(
    1,
    Array.isArray(colLabels) ? colLabels.length : 0,
    ...(Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? r.length : 0)) : [0]),
  )
  wrap.style.setProperty('--cols', String(cols))
  wrap.dataset.cols = String(cols)
  const table = document.createElement('table')
  table.className = 'pv-tbl'
  const cells = Array.isArray(grid) ? grid : []
  if (Array.isArray(colLabels) && colLabels.length) {
    const thead = document.createElement('thead')
    const tr = document.createElement('tr')
    for (const label of colLabels) {
      const th = document.createElement('th')
      th.append(linkifyFragment(label))
      tr.append(th)
    }
    thead.append(tr)
    table.append(thead)
  }
  const tbody = document.createElement('tbody')
  for (const row of cells) {
    const tr = document.createElement('tr')
    for (const cell of Array.isArray(row) ? row : []) {
      const td = document.createElement('td')
      td.append(linkifyFragment(cell ?? ''))
      tr.append(td)
    }
    tbody.append(tr)
  }
  table.append(tbody)
  wrap.append(table)
  return wrap
}

/* ── 分享 / 用其他应用打开：都走原生下载，再由系统面板接手 ──
   页面里 fetch 下来再交给原生，等于把文件在 JS 里过一遍；让原生自己带鉴权头去下更稳。 */
function nativeFileAction(action) {
  const item = VIEW.item
  if (!item?.id) return
  const bridge = window.eabNative
  if (!bridge || typeof bridge.fileAction !== 'function') {
    toast('这个功能要在 App 里用')
    return
  }
  const path = `/api/workspace/files/${encodeURIComponent(item.id)}/download`
  const url = withAs(path)
  const ext = viewExtOf(item)
  const mime = String(item.mime || (ext === 'pdf' ? 'application/pdf' : 'application/octet-stream'))
  let result = 'failed'
  try {
    result = String(bridge.fileAction(action, url, spaceTitleOf(item), getToken(), deviceId(), mime))
  } catch {
    result = 'failed'
  }
  if (result === 'started') toast(action === 'share' ? '准备分享…' : '正在打开…')
  else if (result === 'busy') toast('上一个文件还在准备')
  else toast('没打开，重试一次')
}

window.eabFileEvent = (payload) => {
  if (!payload || typeof payload !== 'object') return
  if (payload.type === 'error') toast(String(payload.message || '没成功'))
  else if (payload.type === 'done' && payload.action === 'share') toast('已交给系统分享')
}

function openViewActions() {
  const item = VIEW.item
  if (!item) return
  openSheet([
    { label: '分享', onClick: () => nativeFileAction('share') },
    { label: '用其他应用打开', onClick: () => nativeFileAction('open') },
    { label: '重命名', onClick: () => openRename(item) },
    { label: '删除', danger: true, onClick: () => confirmDeleteSpace(item, () => go('space')) },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

let renaming = null

function openRename(item) {
  renaming = item
  const input = $('rn-input')
  const isSession = item?.kind === 'session'
  const isFolder = item?.kind === 'folder'
  input.value = isSession ? (item.title || '') : isFolder ? item.name : spaceTitleOf(item)
  $('rn-title').textContent = isSession ? '重命名对话' : isFolder ? '重命名文件夹' : '重命名'
  $('rn-mask').hidden = false
  setTimeout(() => { input.focus(); input.select() }, 40)
}

/** 新建文件夹：同一个弹层换标题，建完停在当前层，不跳进新目录 */
function openNewSpaceFolder() {
  renaming = { kind: 'folder-new' }
  const input = $('rn-input')
  input.value = ''
  $('rn-title').textContent = '新建文件夹'
  $('rn-mask').hidden = false
  setTimeout(() => input.focus(), 40)
}

function closeRename() {
  $('rn-mask').hidden = true
  renaming = null
}

async function submitRename() {
  const item = renaming
  if (!item) return
  const next = String($('rn-input').value || '').trim()
  // 会话改名：一行一个 PATCH，标题上限跟服务端一致（60 字）
  if (item.kind === 'session') {
    const title = next.slice(0, 60)
    if (!title || title === item.title) { closeRename(); return }
    // §200：改完就是新的那行字，不必等服务端确认；动作进队列
    const hit = S.sessions.find((x) => x.id === item.id) || S.archived.find((x) => x.id === item.id)
    if (hit) hit.title = title
    if (S.sessionId === item.id) setChatTitle(title)
    closeRename()
    renderSessions()
    await outboxAdd('ren', item.id, { title })
    toast('已重命名')
    void outboxFlush()
    return
  }
  // 新建文件夹：path 是完整路径，服务端按最后一段建目录，重名会被挡回来
  if (item.kind === 'folder-new') {
    if (!next) { closeRename(); return }
    const path = SPACE.path ? `${SPACE.path}/${next}` : next
    try {
      await api('/api/workspace/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      closeRename()
      await loadSpace()
      toast('已新建文件夹')
    } catch (err) {
      toast(err.message || '没建成')
    }
    return
  }
  // 文件夹改名只换最后一段：整棵目录由服务端搬，前端只要重新拉一次
  if (item.kind === 'folder') {
    if (!next || next === item.name) { closeRename(); return }
    try {
      await api('/api/workspace/folders', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: item.path, newName: next }),
      })
      closeRename()
      await loadSpace()
      toast('已重命名')
    } catch (err) {
      toast(err.message || '改名没成功')
    }
    return
  }
  const current = spaceTitleOf(item)
  if (!next || next === current) { closeRename(); return }
  const dir = String(item.relPath || '').includes('/')
    ? String(item.relPath).slice(0, String(item.relPath).lastIndexOf('/') + 1)
    : CHAT_ATTACH_DIR
  const relPath = `${dir}${safeName(next)}`
  try {
    await api(`/api/workspace/files/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relPath, name: safeName(next) }),
    })
    closeRename()
    await loadSpace()
    toast('已重命名')
  } catch (err) {
    toast(err.message || '改名没成功')
  }
}

function confirmDeleteSpace(item, after) {
  openSheet([
    {
      label: '删除',
      danger: true,
      onClick: async () => {
        try {
          await api(`/api/workspace/files/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
          SPACE.items = SPACE.items.filter((f) => f.id !== item.id)
          // 副标题由 renderSpace 按当前目录重算，这里不再按总数覆盖
          renderSpace()
          toast('已移到回收站')
          // 从预览页删掉的话，这一页已经没有东西可看了，退回云空间
          if (typeof after === 'function') after()
        } catch (err) {
          toast(err.message || '删除失败')
        }
      },
    },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

/* ══════════════════════════════ 朗读与声音（音色方案） */

/**
 * 声音方案完全由服务端管（/api/me/voice）：系统默认一个音色 + 员工自存的若干段「声音描述」。
 * 手机端只做三件事：选当前、试听、增删。不采集录音、不做克隆，所以这里没有麦克风。
 */
const VOICE = { voices: [], loading: false, available: true, preview: null, previewId: '' }

function voiceSend(path, method, body) {
  return api(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
}

async function openVoice() {
  showScreen('voice')
  $('voice-sub').textContent = ''
  // 音色方案也要等网络：先铺四行骨架，形状与 vp-row 一致
  if (!VOICE.voices.length) $('voice-list').innerHTML = skeletonSpaceRows(4)
  await loadVoice()
}

async function loadVoice() {
  if (VOICE.loading) return
  VOICE.loading = true
  try {
    applyVoiceView(await api('/api/me/voice'))
  } catch (err) {
    $('voice-sub').textContent = ''
    if (!VOICE.voices.length) $('voice-list').innerHTML = ''
    toast(err.message || '声音方案加载失败')
  } finally {
    VOICE.loading = false
  }
}

/** GET / PATCH / presets 都返回同一个视图，统一从这里落状态，避免几处各写一遍。 */
function applyVoiceView(data) {
  VOICE.voices = Array.isArray(data?.voices) ? data.voices : []
  VOICE.available = data?.speechAvailable !== false
  const active = VOICE.voices.find((v) => v.active)
  $('voice-sub').textContent = active ? `当前：${active.name}` : ''
  $('voice-tip').hidden = VOICE.available
  renderVoice()
}

function renderVoice() {
  const box = $('voice-list')
  box.innerHTML = ''
  $('btn-voice-new').disabled = false

  for (const v of VOICE.voices) {
    const row = document.createElement('div')
    row.className = 'vp-row' + (v.active ? ' is-on' : '')
    row.dataset.id = v.id
    row.setAttribute('role', 'button')
    row.tabIndex = 0

    const main = document.createElement('span')
    main.className = 'vp-main'
    const name = document.createElement('span')
    name.className = 'vp-name'
    name.textContent = v.name || '未命名'
    if (v.builtin) {
      const badge = document.createElement('span')
      badge.className = 'vp-badge'
      badge.textContent = '内置'
      name.append(badge)
    }
    const desc = document.createElement('span')
    desc.className = 'vp-desc'
    desc.textContent = v.instructions || ''
    main.append(name, desc)
    row.append(main)

    const play = document.createElement('button')
    play.type = 'button'
    play.className = 'vp-play' + (VOICE.previewId === v.id ? ' is-on' : '')
    play.textContent = VOICE.previewId === v.id ? '停止' : '试听'
    play.disabled = !VOICE.available
    play.addEventListener('click', (e) => {
      e.stopPropagation()
      if (VOICE.previewId === v.id) { stopPreview(); return }
      void previewVoice(v)
    })
    row.append(play)

    const check = document.createElement('span')
    check.className = 'vp-check'
    check.setAttribute('aria-hidden', 'true')
    check.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    row.append(check)

    // 点整行切换；自建方案长按删除（和消息长按同一套手感）
    row.addEventListener('click', () => void setActiveVoice(v))
    if (!v.builtin) {
      bindLongPress(row, () => {
        openSheet([
          {
            label: `删除「${v.name || '未命名'}」`,
            danger: true,
            onClick: async () => {
              try {
                stopPreview()
                applyVoiceView(await api(`/api/me/voice/presets/${encodeURIComponent(v.id)}`, { method: 'DELETE' }))
                toast('已删除')
              } catch (err) {
                toast(err.message || '删除失败')
              }
            },
          },
          { label: '取消', cancel: true, onClick: () => {} },
        ])
      })
    }
    box.append(row)
  }
}

async function setActiveVoice(v) {
  if (v.active) return
  stopPreview()
  try {
    applyVoiceView(await voiceSend('/api/me/voice', 'PATCH', { activeVoiceId: v.id }))
    toast(`已切换到「${v.name || '未命名'}」`)
  } catch (err) {
    toast(err.message || '切换失败')
  }
}

function stopPreview() {
  if (VOICE.preview) {
    try { VOICE.preview.pause() } catch { /* ignore */ }
    VOICE.preview = null
  }
  if (VOICE.previewId) {
    VOICE.previewId = ''
    renderVoice()
  }
}

/** 试听走 /api/me/voice/preview：服务端固定念一句，不保存配置。 */
async function previewVoice(v) {
  if (!VOICE.available) { toast('服务端还没配置语音合成模型'); return }
  stopPreview()
  // 先亮按钮，网络慢的时候也有反馈
  VOICE.previewId = v.id
  renderVoice()
  try {
    const out = await voiceSend('/api/me/voice/preview', 'POST', { voiceId: v.id })
    if (!out?.audio) throw new Error('没有拿到音频')
    const audio = new Audio(out.audio)
    VOICE.preview = audio
    audio.onended = () => { if (VOICE.preview === audio) stopPreview() }
    audio.onerror = () => { if (VOICE.preview === audio) stopPreview() }
    await audio.play().catch(() => { throw new Error('这台手机播放不了') })
  } catch (err) {
    if (VOICE.previewId === v.id) { VOICE.previewId = ''; renderVoice() }
    toast(err.message || '试听失败')
  }
}

/* 长按：460ms 生效，手指移动超过 10px 算滚动。
   抬手那一下必然还会有一次 click，而元素自己的 click 监听得比这里早，
   在元素上补 capture 已经晚了（同一元素按注册顺序触发）。所以长按成功时
   临时挂一个 document 捕获监听，把紧接着的那一次 click 吃掉。 */
function bindLongPress(el, fn) {
  let timer = 0
  let sx = 0, sy = 0
  const clear = () => { clearTimeout(timer); timer = 0 }
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0]
    sx = t.clientX; sy = t.clientY
    clear()
    timer = setTimeout(() => {
      timer = 0
      try { if (navigator.vibrate) navigator.vibrate(12) } catch { /* ignore */ }
      fn()
      const stop = (ev) => {
        ev.stopPropagation()
        ev.preventDefault()
        document.removeEventListener('click', stop, true)
      }
      document.addEventListener('click', stop, true)
      // 有的机型抬手不出 click，600ms 后自己收摊，别留一个吃点击的钩子
      setTimeout(() => document.removeEventListener('click', stop, true), 600)
    }, 460)
  }, { passive: true })
  el.addEventListener('touchmove', (e) => {
    const t = e.touches[0]
    if (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10) clear()
  }, { passive: true })
  el.addEventListener('touchend', clear, { passive: true })
  el.addEventListener('touchcancel', clear, { passive: true })
}

function openVoiceNew() {
  $('vp-name').value = ''
  $('vp-desc').value = ''
  $('vp-count').textContent = '0 / 200'
  $('vp-mask').hidden = false
  setTimeout(() => { try { $('vp-name').focus() } catch { /* ignore */ } }, 40)
}

function closeVoiceNew() {
  $('vp-mask').hidden = true
  try { $('vp-desc').blur() } catch { /* ignore */ }
}

async function submitVoiceNew() {
  const name = $('vp-name').value.trim()
  const instructions = $('vp-desc').value.trim()
  if (!instructions) { toast('请填写声音描述'); return }
  const btn = $('vp-ok')
  if (btn.disabled) return
  btn.disabled = true
  try {
    applyVoiceView(await voiceSend('/api/me/voice/presets', 'POST', { name, instructions }))
    closeVoiceNew()
    toast('已保存并启用')
  } catch (err) {
    toast(err.message || '保存失败')
  } finally {
    btn.disabled = false
  }
}

async function loadVersion() {
  try {
    const res = await fetch(withAs('/healthz'), { cache: 'no-store', headers: authHeaders() })
    const body = await res.json().catch(() => null)
    $('me-version').textContent = body?.version ? `版本 ${body.version}` : ''
  } catch { /* 忽略 */ $('me-version').textContent = '' }
}

/* ══════════════════════════════ 应用自更新（服务端管理后台 → APK） */

/**
 * 版本从哪来：管理员在服务端「安装包管理」里给 Android 磁贴传 APK，
 * 手机端拿本机 versionName 去问 /api/mobile/app/update，比出有没有新的。
 * 下载、校验、安装全在原生侧做（见 MainActivity：downloadApk / installApk），
 * 页面只负责提示、进度和按钮态 —— WebView 里下几 MB 的包既慢又会被后台节流。
 */
const UPT = {
  info: null,
  checking: false,
  downloading: false,
  percent: 0,
  error: '',
  shown: false,
  /** 已下好待安装的本地路径：用户去开「允许安装应用」回来时不必重下 */
  readyPath: '',
}
const UPT_SKIP_KEY = 'eab.shell.updateSkip'
let uptRowEl = null

function nativeBridge() {
  try { return inShell() && window.eabNative ? window.eabNative : null } catch { return null }
}

/** 本机安装包信息 {versionName, versionCode, packageName}；浏览器里为 null */
function appInfo() {
  const nat = nativeBridge()
  if (!nat || typeof nat.appInfo !== 'function') return null
  try { return JSON.parse(nat.appInfo() || 'null') } catch { return null }
}

function uptSkipOf(version) {
  try {
    const saved = JSON.parse(localStorage.getItem(UPT_SKIP_KEY) || 'null')
    return Boolean(saved && saved.version === version
      && Date.now() - Number(saved.at || 0) < 24 * 3600 * 1000)
  } catch { return false }
}

function uptSkipFor(version) {
  try { localStorage.setItem(UPT_SKIP_KEY, JSON.stringify({ version, at: Date.now() })) } catch { /* ignore */ }
}

function uptValueText() {
  if (UPT.info?.hasUpdate) return `发现 v${UPT.info.version}`
  const local = appInfo()
  return local?.versionName ? `v${local.versionName}` : '—'
}

function syncUpdateRow() {
  if (!uptRowEl) return
  const value = uptRowEl.querySelector('.row-value')
  if (value) value.textContent = uptValueText()
}

function renderUpdateSheet() {
  const info = UPT.info || {}
  $('upt-ver').textContent = info.version
    ? `v${info.version}${info.size ? ` · ${humanSize(info.size)}` : ''}`
    : ''
  $('upt-notes').textContent = String(info.notes || '').trim() || '包含问题修复与体验优化。'
  $('upt-track').hidden = !UPT.downloading
  $('upt-fill').style.width = `${UPT.downloading ? Math.max(2, UPT.percent) : 0}%`

  const state = $('upt-state')
  const text = UPT.downloading ? `正在下载 ${UPT.percent}%` : UPT.error
  state.textContent = text || ''
  state.hidden = !text

  const primary = $('upt-primary')
  // 包已经落盘（典型场景：刚去开了"允许安装应用"）：按钮是"继续安装"，不是重新下载
  if (UPT.downloading) primary.textContent = '取消'
  else if (UPT.readyPath) primary.textContent = '继续安装'
  else primary.textContent = UPT.error ? '重试' : '立即更新'
  $('upt-secondary').hidden = UPT.downloading
  $('upt-x').hidden = UPT.downloading
}

function openUpdateSheet() {
  if (!UPT.info) return
  $('upt-mask').hidden = false
  UPT.shown = true
  renderUpdateSheet()
}

function closeUpdateSheet() {
  if (UPT.downloading) {
    toast('正在下载，完成后会自动安装')
    return
  }
  $('upt-mask').hidden = true
  UPT.shown = false
  // 用户主动关掉就当天不再自动弹（手动进「我的 → 检查更新」仍可拉起）
  if (UPT.info?.hasUpdate) uptSkipFor(UPT.info.version)
}

function startUpdate() {
  const info = UPT.info
  if (!info) return
  const nat = nativeBridge()
  if (!nat || typeof nat.downloadApk !== 'function') {
    toast('当前环境不支持自动更新')
    return
  }
  const raw = String(info.downloadUrl || '')
  if (!raw) {
    UPT.error = '服务端没有给出下载地址'
    renderUpdateSheet()
    return
  }
  const url = /^https?:/i.test(raw) ? raw : API_BASE + raw
  UPT.downloading = true
  UPT.percent = 0
  UPT.error = ''
  UPT.readyPath = ''
  renderUpdateSheet()

  let result = 'failed'
  try {
    result = String(nat.downloadApk(url, info.fileName || `eab-${info.version}.apk`, info.sha256 || ''))
  } catch { result = 'failed' }
  if (result !== 'started') {
    UPT.downloading = false
    UPT.error = result === 'busy' ? '已经有一个下载在进行' : '下载没有启动，请重试'
    renderUpdateSheet()
  }
}

function cancelUpdate() {
  try { nativeBridge()?.cancelApkDownload?.() } catch { /* ignore */ }
  UPT.downloading = false
  UPT.error = '已取消下载'
  renderUpdateSheet()
}

function installUpdate(path) {
  let result = 'failed'
  try { result = String(nativeBridge().installApk(path)) } catch { result = 'failed' }
  if (result === 'ok') {
    UPT.downloading = false
    UPT.error = ''
    $('upt-mask').hidden = true
    UPT.shown = false
    toast('正在安装，请按系统提示完成')
    return
  }
  if (result === 'need-permission') {
    // 原生已经顺手打开了"允许安装未知应用"的设置页
    UPT.error = '打开「允许安装应用」后，回来再点一次'
  } else if (result === 'missing') {
    UPT.error = '安装包已不存在，请重新下载'
    UPT.readyPath = ''
  } else {
    UPT.error = '安装没有启动，请稍后重试'
  }
  renderUpdateSheet()
}

/** 原生进度回调：{type:'progress'|'done'|'error', ...} */
window.eabUpdateEvent = (event) => {
  let e = event
  if (typeof e === 'string') {
    try { e = JSON.parse(e) } catch { return }
  }
  if (!e || !e.type) return
  if (e.type === 'progress') {
    UPT.percent = Math.max(0, Math.min(100, Number(e.percent) || 0))
    if (UPT.shown) renderUpdateSheet()
    return
  }
  if (e.type === 'done') {
    UPT.downloading = false
    UPT.percent = 100
    UPT.error = ''
    UPT.readyPath = String(e.path || '')
    // 下载是后台线程干的，用户可能已经退到别的应用：给一条系统通知，点回来就能装
    pushSystemNotice('新版本已下好', UPT.info?.version ? `v${UPT.info.version} 等安装` : '点一下安装')
    if (!UPT.shown) openUpdateSheet()
    renderUpdateSheet()
    if (UPT.readyPath) installUpdate(UPT.readyPath)
    return
  }
  if (e.type === 'error') {
    UPT.downloading = false
    UPT.error = String(e.message || '下载失败')
    if (UPT.shown) renderUpdateSheet()
  }
}

/**
 * 问服务端有没有新版本。
 * silent=true 用于启动时自动检查：只在真有新版本、且用户 24 小时内没关过时才弹。
 */
async function checkAppUpdate(opts = {}) {
  if (!inShell()) {
    if (!opts.silent) toast('网页版跟随服务端更新，不需要单独升级')
    return null
  }
  if (UPT.checking) return null
  UPT.checking = true
  try {
    const local = appInfo()
    const current = local?.versionName || ''
    const res = await fetch(withAs(`/api/mobile/app/update?currentVersion=${encodeURIComponent(current)}`), {
      cache: 'no-store',
      headers: authHeaders(),
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok) {
      if (!opts.silent) toast(body?.error?.message || '暂时拿不到更新信息')
      return null
    }
    const data = body.data
    const previous = UPT.info?.version
    UPT.info = data
    syncUpdateRow()

    if (!data.hasUpdate) {
      if (!opts.silent) toast(current ? `已是最新版本 v${current}` : '已是最新版本')
      return data
    }
    // 自动检查：同一次运行里同一版本只弹一次；用户点过"稍后"的话 24 小时内不再打扰
    if (opts.silent && previous === data.version) return data
    if (opts.silent && uptSkipOf(data.version)) return data
    openUpdateSheet()
    return data
  } catch {
    if (!opts.silent) toast('连不上服务，稍后再试')
    return null
  } finally {
    UPT.checking = false
  }
}

function setupUpdate() {
  $('upt-x').addEventListener('click', closeUpdateSheet)
  $('upt-mask').addEventListener('click', (event) => {
    if (event.target === $('upt-mask')) closeUpdateSheet()
  })
  $('upt-secondary').addEventListener('click', closeUpdateSheet)
  $('upt-primary').addEventListener('click', () => {
    if (UPT.downloading) {
      cancelUpdate()
      return
    }
    // 包已下好（常见于"刚去开了安装权限"）：直接装，不重复下
    if (UPT.readyPath) {
      installUpdate(UPT.readyPath)
      return
    }
    startUpdate()
  })
}

/* ══════════════════════════════ 我的 → 登录密码 */

function pwError(message) {
  const box = $('pw-err')
  box.textContent = message || ''
  box.hidden = !message
}

function syncPwSubmit() {
  const next = $('pw-new').value
  const ready = next.length >= 8
    && next === $('pw-new2').value
    && (!S.pwConfigured || $('pw-old').value.length > 0)
  $('pw-submit').disabled = !ready
}

/** 钉钉登录进来的员工先在这里补一个 App 密码，之后就能用账号密码登录 */
function openPasswordScreen() {
  $('pw-old-line').hidden = !S.pwConfigured
  $('pw-hint').textContent = S.pwConfigured
    ? '改完密码，其它设备上的登录会失效，需要重新登录'
    : '设置后，用「工号 / 手机号 / 邮箱 + 这个密码」也能登录'
  $('pw-old').value = ''
  $('pw-new').value = ''
  $('pw-new2').value = ''
  pwError('')
  syncPwSubmit()
  showScreen('pw')
}

function setupPasswordScreen() {
  for (const id of ['pw-old', 'pw-new', 'pw-new2']) {
    $(id).addEventListener('input', () => { pwError(''); syncPwSubmit() })
  }
  $('btn-pw-back').addEventListener('click', () => go('me'))

  $('pw-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    if ($('pw-submit').disabled) return
    const next = $('pw-new').value
    if (next.length < 8) { pwError('新密码至少 8 位'); return }
    if (next !== $('pw-new2').value) { pwError('两次输入不一致'); return }
    const kdf = window.EabKdf
    if (!kdf || typeof kdf.deriveClientVerifier !== 'function') {
      pwError('登录组件没加载完整，请重开 App')
      return
    }
    const submit = $('pw-submit')
    submit.disabled = true
    submit.textContent = '保存中…'
    pwError('')
    try {
      const body = { newVerifier: kdf.deriveClientVerifier(next) }
      if (S.pwConfigured) body.oldVerifier = kdf.deriveClientVerifier($('pw-old').value)
      const res = await api('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      // 改密即吊销旧会话：服务端会把新的 Bearer 一起给回来，换掉本机这一份
      if (res?.token) {
        setToken(res.token)
        if (S.es) { try { S.es.abort() } catch { /* ignore */ } S.es = null }
        openEvents()
      }
      S.pwConfigured = true
      submit.textContent = '保存'
      $('pw-old').value = ''
      $('pw-new').value = ''
      $('pw-new2').value = ''
      go('me')
      renderMe()
      toast(res?.firstSet ? '密码已设置，可以用账号密码登录了' : '密码已修改')
    } catch (err) {
      submit.textContent = '保存'
      syncPwSubmit()
      pwError(err.message || '保存失败，再试一次')
    }
  })
}

/* ══════════════════════════════ 模型与思考档位
 * 契约和桌面端一致：GET /api/chat/models 拿目录，POST /api/chat/sessions/:id/model 存选择，
 * 发消息时只带 reasoningEffort —— 模型本身挂在会话上，不随每条消息重复传。
 */

/** 当前生效的选择：会话里有的以会话为准；新会话还没进列表时先用草稿。 */
function activePick() {
  const hit = S.sessionId ? S.sessions.find((item) => item.id === S.sessionId) : null
  if (hit) return { modelId: hit.modelId || null, effort: hit.reasoningEffort || null }
  return S.draft || { modelId: null, effort: null }
}

function modelOf(id) {
  return (S.catalog?.models || []).find((item) => item.id === id) || null
}

/**
 * §296 这一通里"谁在看"：回 { model, canSee }。
 * 会话绑了模型就按它 —— 服务端不会为了带图就换掉用户选的那个；
 * 没绑（自动）时服务端遇到带图的消息会挑一个能看图的模型，
 * 所以只要目录里真有视觉模型，自动这条仍然算"看得见"。
 * 老目录没有 supportsVision 这一项时不拦（宁可给，也别把能用的能力关了）。
 */
function callVision() {
  const models = S.catalog?.models || []
  const known = models.some((item) => typeof item.supportsVision === 'boolean')
  const bound = modelOf(activePick().modelId)
  if (bound) {
    const canSee = known ? bound.supportsVision === true : bound.supportsVision !== false
    return { model: bound, canSee }
  }
  const auto = modelOf(S.catalog?.autoModelId)
  if (!known) return { model: auto, canSee: true }
  const vision = models.find((item) => item.supportsVision === true) || null
  return { model: vision || auto, canSee: Boolean(vision) }
}

async function ensureCatalog() {
  if (S.catalog) return S.catalog
  S.catalog = await api('/api/chat/models')
  // 转写模型有没有配是目录带回来的：拿到之后才决定麦克风亮不亮
  try { syncVoice() } catch { /* ignore */ }
  try { syncSpeakButtons() } catch { /* ignore */ }
  return S.catalog
}

function syncModelChip() {
  const bar = $('model-bar')
  if (!bar) return
  if (S.catalog && S.catalog.canChat === false) { bar.hidden = true; return }
  const pick = activePick()
  const model = modelOf(pick.modelId)
  const effort = (model?.thinking?.options || []).find((o) => o.id === pick.effort)
  const parts = [model ? model.name : '自动选择']
  if (effort) parts.push(effort.label || effort.id)
  $('model-chip-t').textContent = parts.join(' · ')
  bar.hidden = false
}

/* ══════════════════════════════ 输入区三颗胶囊：电脑 / 项目 / 技能模式

   和桌面端同一套语义，三颗各回答一个问题，不互相顶替：
   · 电脑：这条会话在哪执行——对话（不占电脑）/ 本地电脑（具体哪一台）/ 云电脑；
   · 项目：文件走哪个项目——按当前执行位置给这一侧的清单（本地电脑给本地项目，其余给云空间项目）；
   · 技能：这一轮放开多少技能——执行 / 计划 / 问答，对应服务端 craft / plan / ask。
   已有的会话点了就写服务端；新会话还没有 id，先记草稿，随首条消息一起下发。 */

const CAP_TARGET_META = {
  chat: {
    label: '对话',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 3.4h9.6a1.2 1.2 0 0 1 1.2 1.2v5.5a1.2 1.2 0 0 1-1.2 1.2H8l-3 2.1v-2.1H3.2A1.2 1.2 0 0 1 2 10.1V4.6a1.2 1.2 0 0 1 1.2-1.2Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M5.1 7.2h5.8" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
  },
  local: {
    label: '本地电脑',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="3" width="11.6" height="7.6" rx="1.1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.2 13h5.6M8 10.6v2.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  },
  cloud: {
    label: '云电脑',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 11.5h7a2.4 2.4 0 0 0 .3-4.8A3.6 3.6 0 0 0 5 5.5a3 3 0 0 0-.5 6Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  },
}
const CAP_MODE_META = {
  craft: { label: '执行', desc: '放开全部技能，可以改文件、跑命令' },
  plan: { label: '计划', desc: '只调研出方案，不动文件和命令' },
  ask: { label: '问答', desc: '只查资料和文件，不改动' },
}
const CAP_MODE_ORDER = ['craft', 'plan', 'ask']
const ICON_CAP_PROJECT = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.3 5.2a1.3 1.3 0 0 1 1.3-1.3h2.2l1 1.2h4.6a1.3 1.3 0 0 1 1.3 1.3v4.9a1.3 1.3 0 0 1-1.3 1.3H3.6a1.3 1.3 0 0 1-1.3-1.3z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>'
const ICON_CAP_MODE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.4 8h3l1.6-3.4L9.4 11l1.4-3h2.8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'

const EMPTY_CAPS = { target: 'chat', deviceId: '', projectId: '', projectName: '', projectOrigin: '', mode: 'craft' }

/** 会话上记着的执行位置与项目：列表接口就有这些字段，不用再单独问一次。 */
function capsFromSession(s) {
  const env = s.environment === 'local' || s.environment === 'cloud' ? s.environment : 'none'
  const target = env === 'local' && s.deviceId
    ? 'local'
    : env === 'cloud' || s.projectMode === 'task' ? 'cloud' : 'chat'
  return {
    target,
    deviceId: target === 'local' ? String(s.deviceId || '') : '',
    projectId: s.spaceId || '',
    projectName: s.projectName || '',
    projectOrigin: s.spaceKind === 'cloud' ? 'cloud' : s.spaceId ? 'local' : '',
    mode: S.modes[s.id] || 'craft',
  }
}

/** 胶囊当前值：有会话读会话，新会话读草稿。列表刷新后也要对一遍。 */
function refreshCaps() {
  if (S.sessionId) {
    const s = S.sessions.find((x) => x.id === S.sessionId)
    S.caps = s ? capsFromSession(s) : { ...EMPTY_CAPS, ...(S.capsDraft || {}) }
  } else {
    S.caps = { ...EMPTY_CAPS, ...(S.capsDraft || {}) }
  }
  renderCaps()
}

function renderCaps() {
  const c = S.caps
  const meta = CAP_TARGET_META[c.target] || CAP_TARGET_META.chat
  const dev = (S.devices || []).find((d) => d.deviceId === c.deviceId)
  const computerT = $('cap-computer-t')
  if (!computerT) return
  $('cap-computer-ico').innerHTML = meta.icon
  computerT.textContent = c.target === 'local' ? (dev?.name || meta.label) : meta.label
  // 不是「对话」就把胶囊点亮：这一轮真的派给电脑了，不能看起来和默认一样
  $('cap-computer').classList.toggle('is-away', c.target !== 'chat')
  /* §248：项目只在派了电脑时才有意义——纯对话不落文件，没有项目可绑，
     这时候把胶囊收起来，别让人点开一张只能选「不使用项目」的表。 */
  const onComputer = c.target === 'local' || c.target === 'cloud'
  $('cap-project').hidden = !onComputer
  $('cap-project-ico').innerHTML = ICON_CAP_PROJECT
  $('cap-project-t').textContent = c.projectName || '项目'
  $('cap-project').classList.toggle('is-away', Boolean(c.projectId))
  const mode = CAP_MODE_META[c.mode] || CAP_MODE_META.craft
  $('cap-mode-ico').innerHTML = ICON_CAP_MODE
  $('cap-mode-t').textContent = mode.label
  $('cap-mode').classList.toggle('is-away', c.mode !== 'craft')
}

/** 在线电脑清单：只在打开胶囊时才拉，失败就当没有——只有「对话」和「云电脑」也不是不能用。 */
async function ensureDevices(force = false) {
  if (!force && Array.isArray(S.devices)) return S.devices
  if (!getToken()) { S.devices = []; return S.devices }
  try {
    const data = await api('/api/desktop/devices')
    S.devices = Array.isArray(data?.devices) ? data.devices : []
  } catch {
    S.devices = []
  }
  renderCaps()
  return S.devices
}

/** 项目清单按「在哪执行」分两份：本地电脑看本地项目，其余看云空间项目。 */
async function ensureProjects(origin) {
  const key = origin === 'cloud' ? 'cloud' : 'local'
  if (Array.isArray(S.projects[key])) return S.projects[key]
  if (!getToken()) { S.projects[key] = []; return S.projects[key] }
  try {
    const data = await api(`/api/local-projects?origin=${key}`)
    S.projects[key] = Array.isArray(data?.projects) ? data.projects : []
  } catch {
    S.projects[key] = []
  }
  return S.projects[key]
}

/** 会话模式的真实值不在列表接口里，单独问一次；问不到就按执行兜底。 */
async function ensureSessionMode(sessionId) {
  if (!sessionId || S.modes[sessionId]) return
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/mode`)
    S.modes[sessionId] = data?.mode || 'craft'
  } catch {
    S.modes[sessionId] = 'craft'
  }
  if (S.sessionId === sessionId) refreshCaps()
}

/** 选完立刻写回：胶囊自己的文字就是回执，不再另弹提示；失败才说话。 */
async function applyCaps(patch) {
  const next = { ...S.caps, ...patch }
  // 回到「对话」就没有工作区：项目一并解绑，避免这条会话留着一个看不见的绑定
  if (next.target === 'chat') {
    next.deviceId = ''
    next.projectId = ''
    next.projectName = ''
    next.projectOrigin = ''
  }
  // 执行位置换了，项目跟不过去的那种直接解除：本地项目只能跟着它那台电脑，云项目只能跟云电脑
  if (next.projectOrigin) {
    const fits = next.projectOrigin === 'cloud'
      ? next.target === 'cloud'
      : next.target === 'local'
    if (!fits) {
      next.projectId = ''
      next.projectName = ''
      next.projectOrigin = ''
    }
  }
  S.caps = next
  if (!S.sessionId) {
    S.capsDraft = { ...next }
    renderCaps()
    return
  }
  renderCaps()
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(S.sessionId)}/runtime`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: next.target,
        deviceId: next.target === 'local' ? (next.deviceId || null) : null,
        projectId: next.projectId || null,
      }),
    })
    // 服务端可能替我们改类型（有项目就是工作任务），以它回的为准
    const s = data?.session
    const rec = S.sessions.find((x) => x.id === S.sessionId)
    if (s && rec) {
      rec.projectMode = s.projectMode || rec.projectMode
      rec.environment = s.environment || rec.environment
      rec.deviceId = s.deviceId || null
      rec.spaceId = s.spaceId || null
      rec.spaceKind = s.spaceKind || rec.spaceKind
      rec.projectName = s.project?.name || null
      void mirrorPatchSession(rec.id, {
        projectMode: rec.projectMode,
        environment: rec.environment,
        deviceId: rec.deviceId,
        spaceId: rec.spaceId,
        spaceKind: rec.spaceKind,
        projectName: rec.projectName,
      })
      refreshCaps()
      renderSessions()
    }
  } catch (err) {
    // 服务端版本落后时别把「接口不存在: PATCH /api/chat/…」这种内部路径糊到用户脸上
    const msg = err && err.status === 404 ? '这台服务端还不支持切换执行位置' : (err.message || '切换没成功')
    toast(msg)
    refreshCaps()
  }
}

async function applyMode(mode) {
  const next = CAP_MODE_META[mode] ? mode : 'craft'
  S.caps.mode = next
  if (S.sessionId) S.modes[S.sessionId] = next
  if (S.sessionId) void mirrorPatchSession(S.sessionId, { mode: next })
  else S.capsDraft = { ...S.caps }
  renderCaps()
  if (!S.sessionId) return
  try {
    await api(`/api/chat/sessions/${encodeURIComponent(S.sessionId)}/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: next }),
    })
  } catch (err) {
    toast(err.message || '模式没切过去')
  }
}

async function openComputerSheet() {
  const items = [
    {
      label: '对话',
      desc: '直接对话，不占用电脑',
      on: S.caps.target === 'chat',
      onClick: () => applyCaps({ target: 'chat', deviceId: '' }),
    },
    {
      label: '云电脑',
      desc: '在个人云空间执行任务',
      on: S.caps.target === 'cloud',
      onClick: () => applyCaps({ target: 'cloud', deviceId: '' }),
    },
  ]
  // 设备清单要走网络：弹层先开出来、底下挂两行骨架，别让指尖点空了等
  openSheet(items, { skeleton: 2 })
  // §251 共享会话和设备清单一起来：只在真有共享时才多一条入口，没有就一条都不多
  const [devices, shares] = await Promise.all([ensureDevices(true), observeSessions()])
  for (const d of devices) {
    items.push({
      label: d.name || '这台电脑',
      desc: '在这台电脑上执行任务',
      on: S.caps.target === 'local' && S.caps.deviceId === d.deviceId,
      onClick: () => applyCaps({ target: 'local', deviceId: d.deviceId }),
    })
    const share = shares.find((s) => s.deviceId === d.deviceId)
    if (share) {
      items.push({
        label: '看电脑画面',
        desc: '这台电脑正在共享桌面',
        onClick: () => openLive({ ...share, desktopName: d.name || share.desktopName }),
      })
    }
  }
  openSheet(items, { keep: true })
}

/* ══════════════════════════════ §251 看电脑画面
   桌面端开共享后，帧走 /api/desktop/observe/sessions/:id/stream（SSE，只推 JPEG/PNG 帧）。
   手机这边只带 Bearer、不带 Cookie，EventSource 加不了请求头，所以用 fetch 读流自己拆帧：
   每帧是一张图的 base64，直接换 <img src>，不解码到 canvas，也就不需要管帧率与缩放。 */
const LIVE = {
  on: false, id: '', name: '', ctl: null, paused: false, got: 0, seq: 0, ended: false,
  control: false, ctlToken: '', renewTimer: null, note: '', noteUntil: 0,
}

const LIVE_SAY = { wait: '连接中', live: '实时', hold: '已暂停', down: '连接中断', ended: '共享已结束' }

/** 当前账号正在共享的会话（只留还活着的） */
async function observeSessions() {
  try {
    const d = await api('/api/desktop/observe/sessions')
    const list = Array.isArray(d?.sessions) ? d.sessions : []
    return list.filter((s) => s && s.id && s.status === 'active')
  } catch {
    return []
  }
}

function liveSay(state) {
  const sub = $('live-sub')
  if (sub) {
    // 每来一帧都会把状态写回「实时」，临时提示靠 note 顶住，别被下一帧冲掉
    const hold = state === 'live' && LIVE.note && Date.now() < LIVE.noteUntil
    sub.textContent = hold ? LIVE.note : (LIVE_SAY[state] || '')
    sub.classList.toggle('is-warn', state === 'down' || hold)
  }
  const stage = $('live-stage')
  if (stage) stage.dataset.state = state
}

function livePaint(frame) {
  if (!frame || !frame.data || LIVE.paused) return
  const img = $('live-img')
  if (!img) return
  const mime = frame.mime === 'image/png' ? 'image/png' : 'image/jpeg'
  LIVE.seq = Number(frame.seq || LIVE.seq) || LIVE.seq
  img.src = `data:${mime};base64,${frame.data}`
  LIVE.got += 1
  liveSay('live')
}

async function openLive(session) {
  if (!session || !session.id) return
  liveStop()
  liveControlOff()
  LIVE.on = true
  LIVE.id = String(session.id)
  LIVE.name = session.desktopName || '这台电脑'
  LIVE.paused = false
  LIVE.ended = false
  LIVE.got = 0
  LIVE.note = ''
  LIVE.noteUntil = 0
  LIVE_KEY.mod = ''
  LIVE_KEY.composing = false
  const title = $('live-title')
  if (title) title.textContent = LIVE.name
  $('btn-live-pause')?.setAttribute('aria-pressed', 'false')
  $('btn-live-pause')?.setAttribute('aria-label', '暂停画面')
  $('btn-live-control')?.setAttribute('aria-pressed', 'false')
  $('live-img')?.removeAttribute('src')
  syncLiveControl()
  liveSay('wait')
  showScreen('live')
  void liveStream()
}

function liveStop() {
  try { LIVE.ctl?.abort() } catch { /* ignore */ }
  LIVE.ctl = null
}

function closeLive() {
  LIVE.on = false
  liveStop()
  liveControlOff()
  $('live-img')?.removeAttribute('src')
  showScreen(S.sessionId ? 'chat' : 'list')
}

function toggleLivePause() {
  if (!LIVE.on) return
  LIVE.paused = !LIVE.paused
  const btn = $('btn-live-pause')
  btn?.setAttribute('aria-pressed', LIVE.paused ? 'true' : 'false')
  btn?.setAttribute('aria-label', LIVE.paused ? '继续画面' : '暂停画面')
  liveSay(LIVE.paused ? 'hold' : 'live')
}

/** 读 SSE：ready 里可能带一张最新帧（刚进来就有画面），之后每来一帧换一次 src */
async function liveStream() {
  liveStop()
  if (needsInsecureAck()) { showInsecureWarn(); liveSay('down'); return }
  const ctl = new AbortController()
  LIVE.ctl = ctl
  try {
    const res = await fetch(withAs(`/api/desktop/observe/sessions/${encodeURIComponent(LIVE.id)}/stream`), {
      headers: authHeaders(),
      cache: 'no-store',
      signal: ctl.signal,
    })
    if (!res.ok || !res.body) throw new Error(`stream ${res.status}`)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    while (LIVE.on && !ctl.signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let cut = buf.indexOf('\n\n')
      while (cut >= 0) {
        const block = buf.slice(0, cut)
        buf = buf.slice(cut + 2)
        cut = buf.indexOf('\n\n')
        const line = block.split('\n').find((l) => l.startsWith('data:'))
        if (!line) continue
        let ev = null
        try { ev = JSON.parse(line.slice(5).trim()) } catch { continue }
        if (ev && ev.type === 'ready') { if (ev.frame) livePaint(ev.frame); continue }
        if (ev && ev.type === 'frame') { livePaint(ev.frame); continue }
        if (ev && ev.type === 'closed') { LIVE.ended = true; liveSay('ended'); liveStop(); return }
      }
    }
    if (LIVE.on && !LIVE.ended) liveSay('ended')
  } catch {
    // 主动返回时 abort 会走到这里，不算断线
    if (LIVE.on && !LIVE.ended) liveSay('down')
  }
}

$('btn-live-back')?.addEventListener('click', () => closeLive())
$('btn-live-pause')?.addEventListener('click', () => toggleLivePause())

/* ══════════════════════════════ §252 手机反控这台电脑
   服务端只发资格（/control 租约）和排队（/input），真正落到系统上是桌面端自己拉取执行。
   这一节做指针：点、拖、双击；键盘见下面的 §253。 */
const LIVE_INPUT = { queue: [], busy: false, pressed: false, downAt: 0, downX: 0, downY: 0, moved: false, detail: 1, tapAt: 0, tapX: 0, tapY: 0, moveAt: 0 }

const LIVE_LEASE_MS = 120000

function liveNote(text, ms = 2500) {
  LIVE.note = text
  LIVE.noteUntil = Date.now() + ms
  liveSay('live')
}

/** 把屏幕坐标换成画面里的比例：桌面那边只认 0~1，不认像素 */
function liveRatio(ev) {
  const r = $('live-img')?.getBoundingClientRect()
  if (!r || !r.width || !r.height) return null
  return {
    x: Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)),
    y: Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height)),
  }
}

async function liveFetch(path, body) {
  const headers = { ...authHeaders(), 'content-type': 'application/json' }
  if (LIVE.ctlToken) headers['x-eab-observe-control'] = LIVE.ctlToken
  const res = await fetch(withAs(`/api/desktop/observe/sessions/${encodeURIComponent(LIVE.id)}${path}`), {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
    cache: 'no-store',
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || data.ok === false) throw new Error(`live ${path} ${res.status}`)
  return data.data || {}
}

function syncLiveControl() {
  const btn = $('btn-live-control')
  btn?.setAttribute('aria-pressed', LIVE.control ? 'true' : 'false')
  btn?.setAttribute('aria-label', LIVE.control ? '停止操作这台电脑' : '操作这台电脑')
  const stage = $('live-stage')
  if (stage) stage.dataset.ctl = LIVE.control ? '1' : '0'
  liveKeysSync()
}

function liveControlOff() {
  if (LIVE.ctlToken) void liveFetch('/control', { action: 'release', token: LIVE.ctlToken }).catch(() => {})
  if (LIVE.renewTimer) clearInterval(LIVE.renewTimer)
  LIVE.renewTimer = null
  LIVE.control = false
  LIVE.ctlToken = ''
  LIVE_INPUT.queue.length = 0
  LIVE_INPUT.pressed = false
  LIVE_KEY.mod = ''
  LIVE_KEY.composing = false
  $('live-type')?.blur()
  syncLiveControl()
}

async function toggleLiveControl() {
  if (!LIVE.on) return
  if (LIVE.control) { liveControlOff(); return }
  if (needsInsecureAck()) { showInsecureWarn(); return }
  try {
    const d = await liveFetch('/control', { action: 'acquire', leaseMs: LIVE_LEASE_MS })
    if (!d?.token) throw new Error('no token')
    LIVE.ctlToken = String(d.token)
    LIVE.control = true
    LIVE.renewTimer = setInterval(() => { void liveControlRenew() }, Math.round(LIVE_LEASE_MS / 3))
    syncLiveControl()
  } catch {
    liveControlOff()
    liveNote('操作被占用')
  }
}

async function liveControlRenew() {
  if (!LIVE.control) return
  try {
    await liveFetch('/control', { action: 'renew', leaseMs: LIVE_LEASE_MS })
  } catch {
    LIVE.renewTimer && clearInterval(LIVE.renewTimer)
    LIVE.renewTimer = null
    LIVE.control = false
    LIVE.ctlToken = ''
    LIVE_INPUT.queue.length = 0
    syncLiveControl()
    liveNote('操作已收回')
  }
}

/** 输入串行发：一次只飞一条，指针位移滚得比网络快，挤在一起就只留最新的 */
async function liveInputPump() {
  if (LIVE_INPUT.busy) return
  LIVE_INPUT.busy = true
  try {
    while (LIVE_INPUT.queue.length) {
      if (!LIVE.on || !LIVE.control || !LIVE.ctlToken) { LIVE_INPUT.queue.length = 0; break }
      const next = LIVE_INPUT.queue.shift()
      try {
        await liveFetch('/input', next)
      } catch {
        LIVE_INPUT.queue.length = 0
        LIVE.control = false
        LIVE.ctlToken = ''
        if (LIVE.renewTimer) clearInterval(LIVE.renewTimer)
        LIVE.renewTimer = null
        syncLiveControl()
        liveNote('操作已收回')
        break
      }
    }
  } finally {
    LIVE_INPUT.busy = false
  }
}

function liveInputPush(payload) {
  if (!LIVE.control || !LIVE.ctlToken) return
  LIVE_INPUT.queue.push(payload)
  if (LIVE_INPUT.queue.length > 32) LIVE_INPUT.queue.splice(0, LIVE_INPUT.queue.length - 32)
  void liveInputPump()
}

function livePointerDown(ev) {
  if (!LIVE.control || !LIVE.on) return
  const p = liveRatio(ev)
  if (!p) return
  ev.preventDefault()
  const now = Date.now()
  const near = Math.abs(ev.clientX - LIVE_INPUT.tapX) < 40 && Math.abs(ev.clientY - LIVE_INPUT.tapY) < 40
  LIVE_INPUT.detail = now - LIVE_INPUT.tapAt < 320 && near ? 2 : 1
  LIVE_INPUT.downAt = now
  LIVE_INPUT.downX = ev.clientX
  LIVE_INPUT.downY = ev.clientY
  LIVE_INPUT.moved = false
  LIVE_INPUT.pressed = true
  LIVE_INPUT.moveAt = 0
  try { ev.target.setPointerCapture?.(ev.pointerId) } catch { /* ignore */ }
  liveInputPush({ kind: 'pointer', action: 'down', xRatio: p.x, yRatio: p.y, buttons: 1, detail: LIVE_INPUT.detail })
}

function livePointerMove(ev) {
  if (!LIVE.control || !LIVE.on || !LIVE_INPUT.pressed) return
  const p = liveRatio(ev)
  if (!p) return
  if (!LIVE_INPUT.moved) {
    if (Math.abs(ev.clientX - LIVE_INPUT.downX) < 6 && Math.abs(ev.clientY - LIVE_INPUT.downY) < 6) return
    LIVE_INPUT.moved = true
  }
  ev.preventDefault()
  const now = Date.now()
  if (now - LIVE_INPUT.moveAt < 50) return
  LIVE_INPUT.moveAt = now
  liveInputPush({ kind: 'pointer', action: 'move', xRatio: p.x, yRatio: p.y, buttons: 1, detail: 1 })
}

function livePointerUp(ev) {
  if (!LIVE.control || !LIVE.on || !LIVE_INPUT.pressed) return
  const p = liveRatio(ev)
  if (!p) return
  ev.preventDefault()
  LIVE_INPUT.pressed = false
  liveInputPush({ kind: 'pointer', action: 'up', xRatio: p.x, yRatio: p.y, buttons: 0, detail: LIVE_INPUT.detail })
  if (!LIVE_INPUT.moved && Date.now() - LIVE_INPUT.downAt < 400) {
    LIVE_INPUT.tapAt = Date.now()
    LIVE_INPUT.tapX = ev.clientX
    LIVE_INPUT.tapY = ev.clientY
  } else {
    LIVE_INPUT.tapAt = 0
  }
}

$('btn-live-control')?.addEventListener('click', () => void toggleLiveControl())
$('live-stage')?.addEventListener('pointerdown', livePointerDown, { passive: false })
$('live-stage')?.addEventListener('pointermove', livePointerMove, { passive: false })
$('live-stage')?.addEventListener('pointerup', livePointerUp, { passive: false })
$('live-stage')?.addEventListener('pointercancel', livePointerUp, { passive: false })

/* ══════════════════════════════ §253 反控键盘
   服务端只排队，真正上屏靠桌面端把 key / text / modifiers 换成 PostKey 与 PostChar。
   中文必须过输入法：另放一个看不见的 textarea 收字，组合结束才发，
   免得把拼音中间态打进对面的窗口；功能键直接发 key，Ctrl 按一次只算一次。 */
const LIVE_KEY = { mod: '', composing: false }

const LIVE_KEY_SPECIAL = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']

function liveKeysSync() {
  const bar = $('live-keys')
  if (bar) bar.hidden = !(LIVE.on && LIVE.control && !LIVE.ended)
  const ctrl = $('btn-live-ctrl')
  ctrl?.setAttribute('aria-pressed', LIVE_KEY.mod === 'ctrl' ? 'true' : 'false')
}

function liveTypeOpen() {
  const el = $('live-type')
  if (!el) return
  if (!LIVE.control) { liveNote('先打开操作'); return }
  el.value = ''
  el.focus()
}

/** 换行不能当普通字符发：按段拆开，段与段之间补一个 Enter；长段再切片，别顶到服务端 4000 字上限 */
function liveTypeSend(text) {
  const raw = String(text || '').replace(/\r/g, '')
  if (!raw) return
  const parts = raw.split('\n')
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) liveInputPush({ kind: 'key', key: 'Enter', text: '', modifiers: [] })
    for (let at = 0; at < parts[i].length; at += 800) {
      liveInputPush({ kind: 'key', key: '', text: parts[i].slice(at, at + 800), modifiers: [] })
    }
  }
}

function liveKeyTap(key) {
  const k = String(key || '')
  if (!k) return
  if (!LIVE.control || !LIVE.ctlToken) { liveNote('先打开操作'); return }
  const mods = LIVE_KEY.mod ? [LIVE_KEY.mod] : []
  liveInputPush({ kind: 'key', key: k, text: '', modifiers: mods })
  if (mods.length) { LIVE_KEY.mod = ''; liveKeysSync() }
}

/** 输入法写完整词再发：组合中的拼音不上屏 */
function liveTypeFlush() {
  const el = $('live-type')
  if (!el) return
  const v = el.value
  if (!v) return
  el.value = ''
  liveTypeSend(v)
}

$('btn-live-type')?.addEventListener('click', () => liveTypeOpen())
$('btn-live-ctrl')?.addEventListener('click', () => {
  LIVE_KEY.mod = LIVE_KEY.mod === 'ctrl' ? '' : 'ctrl'
  liveKeysSync()
})
$('live-keys')?.querySelectorAll('[data-live-key]').forEach((btn) => {
  btn.addEventListener('click', () => liveKeyTap(btn.dataset.liveKey))
})
$('live-type')?.addEventListener('compositionstart', () => { LIVE_KEY.composing = true })
$('live-type')?.addEventListener('compositionend', () => {
  LIVE_KEY.composing = false
  liveTypeFlush()
})
$('live-type')?.addEventListener('input', (ev) => {
  if (LIVE_KEY.composing || ev.isComposing) return
  liveTypeFlush()
})
$('live-type')?.addEventListener('keydown', (ev) => {
  if (LIVE_KEY.composing) return
  const el = $('live-type')
  // 本地还有没发出去的字时，退格先删本地
  if (ev.key === 'Backspace' && el && el.value) return
  if (!LIVE_KEY_SPECIAL.includes(ev.key)) return
  ev.preventDefault()
  liveKeyTap(ev.key)
})

async function openProjectSheet() {
  const origin = S.caps.target === 'local' ? 'local' : 'cloud'
  const items = [{
    label: '不使用项目',
    desc: origin === 'local' ? '文件留在云空间，不绑定项目' : '文件留在云空间，不绑定项目',
    on: !S.caps.projectId,
    onClick: () => applyCaps({ projectId: '', projectName: '', projectOrigin: '' }),
  }]
  // 项目清单同理：先开弹层铺两行骨架，清单回来原地填
  openSheet(items, { skeleton: 2 })
  const list = await ensureProjects(origin)
  for (const p of list) {
    items.push({
      label: p.name,
      desc: p.origin === 'cloud'
        ? '云空间项目'
        : `${p.deviceName || '这台电脑'}${p.deviceOnline === false ? ' · 离线' : ''}`,
      on: S.caps.projectId === p.id,
      onClick: () => applyCaps(p.origin === 'cloud'
        ? { target: 'cloud', deviceId: '', projectId: p.id, projectName: p.name, projectOrigin: 'cloud' }
        : { target: 'local', deviceId: p.deviceId || '', projectId: p.id, projectName: p.name, projectOrigin: 'local' }),
    })
  }
  openSheet(items, { keep: true })
}

function openModeSheet() {
  openSheet(CAP_MODE_ORDER.map((key) => {
    const meta = CAP_MODE_META[key]
    return { label: meta.label, desc: meta.desc, on: S.caps.mode === key, onClick: () => applyMode(key) }
  }))
}

for (const [id, fn] of [['cap-computer', openComputerSheet], ['cap-project', openProjectSheet], ['cap-mode', openModeSheet]]) {
  // 技能模式那种同步弹层没有 promise，统一 Promise.resolve 一下再兜错
  $(id)?.addEventListener('click', () => { Promise.resolve(fn()).catch((err) => toast(err.message || '打不开')) })
}

/** 选择写回会话；新会话还没有 id 时先存在草稿里，首条消息拿到 sessionId 再补写。 */
async function savePick(modelId, effort) {
  if (!S.sessionId) {
    S.draft = { modelId, effort }
    return
  }
  const data = await api(`/api/chat/sessions/${encodeURIComponent(S.sessionId)}/model`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelId: modelId || null, reasoningEffort: effort || null }),
  })
  const hit = S.sessions.find((item) => item.id === S.sessionId)
  if (hit) {
    hit.modelId = data?.modelId ?? null
    hit.reasoningEffort = data?.reasoningEffort ?? null
  } else {
    S.draft = { modelId: data?.modelId ?? null, effort: data?.reasoningEffort ?? null }
  }
}

/** 换模型时档位跟着走：新模型支持当前档位就留，否则回到它的默认档；没有思考配置就清空。 */
async function applyModel(modelId) {
  const model = modelOf(modelId)
  const options = model?.thinking?.enabled ? (model.thinking.options || []) : []
  const current = activePick().effort
  const keep = options.some((o) => o.id === current)
  const effort = options.length ? (keep ? current : (model.thinking.defaultEffort || options[0].id)) : null
  await savePick(modelId, effort)
  syncModelChip()
}

async function applyEffort(effortId) {
  await savePick(activePick().modelId, effortId)
  syncModelChip()
}

function msheetRow(label, sub, on, onClick) {
  const row = document.createElement('button')
  row.type = 'button'
  row.className = `mrow${on ? ' is-on' : ''}`
  const main = document.createElement('span')
  main.className = 'mrow-main'
  const title = document.createElement('b')
  title.textContent = label
  main.append(title)
  if (sub) {
    const hint = document.createElement('em')
    hint.textContent = sub
    main.append(hint)
  }
  const tick = document.createElement('i')
  tick.className = 'mrow-tick'
  row.append(main, tick)
  row.addEventListener('click', onClick)
  return row
}

async function openModelPanel() {
  let catalog = null
  try { catalog = await ensureCatalog() } catch (err) { toast(err.message || '模型列表没取到'); return }
  const sheet = $('sheet')
  sheet.innerHTML = ''

  const head = document.createElement('div')
  head.className = 'msheet-head'
  const title = document.createElement('span')
  title.textContent = '选择模型'
  const done = document.createElement('button')
  done.type = 'button'
  done.className = 'msheet-done'
  done.textContent = '完成'
  done.addEventListener('click', closeSheet)
  head.append(title, done)
  sheet.append(head)

  const pick = activePick()
  const list = document.createElement('div')
  list.className = 'msheet-list'
  list.append(msheetRow('自动选择', '按任务类型与实测速度自动路由', !pick.modelId, async () => {
    try {
      await savePick(null, null)
      syncModelChip()
      openModelPanel()
    } catch (err) { toast(err.message || '没保存上') }
  }))

  for (const model of catalog.models || []) {
    const tag = Array.isArray(model.tags) && model.tags.length ? ` · ${model.tags[0]}` : ''
    const sub = `${model.desc || ''}${tag}`.trim()
    list.append(msheetRow(model.name || model.id, sub, pick.modelId === model.id, async () => {
      try {
        await applyModel(model.id)
        openModelPanel()
      } catch (err) { toast(err.message || '没保存上') }
    }))
  }
  sheet.append(list)

  const model = modelOf(pick.modelId)
  const options = model?.thinking?.enabled ? (model.thinking.options || []) : []
  if (options.length) {
    const sub = document.createElement('p')
    sub.className = 'msheet-sub'
    sub.textContent = '思考深度'
    const box = document.createElement('div')
    box.className = 'efforts'
    for (const option of options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `effort${(pick.effort || model.thinking.defaultEffort) === option.id ? ' is-on' : ''}`
      btn.textContent = option.label || option.id
      if (option.hint) btn.title = option.hint
      btn.addEventListener('click', async () => {
        try {
          await applyEffort(option.id)
          openModelPanel()
        } catch (err) { toast(err.message || '没保存上') }
      })
      box.append(btn)
    }
    sheet.append(sub, box)
  }

  $('sheet-mask').hidden = false
}

$('btn-model').addEventListener('click', openModelPanel)

/* ══════════════════════════════ 弹层 */

/* 长按刚弹出动作表时，抬手那一下会被浏览器补成一次 click 落在蒙层上，
   不挡的话表刚出来就被自己关了。开表 320ms 内的蒙层点击一律不认。 */
let sheetOpenedAt = 0

function openSheet(items, opts = {}) {
  const sheet = $('sheet')
  // keep：同一张弹层原地换内容（电脑/项目清单回来时），不重置"刚打开"的防误触计时
  if (!opts.keep) sheetOpenedAt = Date.now()
  // 浮动卡（会话长按）：白卡浮在压暗的页面上，不占满底部
  $('sheet-mask').classList.toggle('is-float', opts.floating === true)
  sheet.classList.toggle('is-float', opts.floating === true)
  sheet.innerHTML = ''
  // 长按会话出来的表：顶上先摆一条"你在操作谁"，动作表就不会张冠李戴
  if (opts.head) {
    const head = document.createElement('div')
    head.className = 'sheet-head'
    const ico = document.createElement('span')
    ico.className = 'sheet-head-ico' + (opts.head.work ? ' is-work' : '')
    ico.innerHTML = opts.head.icon || ''
    const t = document.createElement('span')
    t.className = 'sheet-head-t'
    t.textContent = opts.head.title || ''
    head.append(ico, t)
    sheet.append(head)
    const gap = document.createElement('div')
    gap.className = 'sheet-gap'
    sheet.append(gap)
  }
  for (const item of items) {
    // 「取消」单独一组：中间垫一条灰缝，别跟正文动作挤在一起
    if ((item.cancel || item.gap) && sheet.children.length) {
      const gap = document.createElement('div')
      gap.className = 'sheet-gap'
      sheet.append(gap)
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sheet-item' + (item.danger ? ' danger' : '') + (item.cancel ? ' cancel' : '') + (item.icon ? ' is-icon' : '')
    // 带说明的选项（电脑 / 项目 / 技能模式）：标题一行、副行一句；选中的那项右侧一个勾
    if (item.desc) {
      btn.classList.add('is-rich')
      if (item.on) btn.classList.add('is-on')
      const main = document.createElement('span')
      main.className = 'sheet-item-main'
      const t = document.createElement('span')
      t.className = 'sheet-item-t'
      t.textContent = item.label
      const s = document.createElement('span')
      s.className = 'sheet-item-s'
      s.textContent = item.desc
      main.append(t, s)
      btn.append(main)
      if (item.on) {
        const check = document.createElement('span')
        check.className = 'sheet-item-check'
        check.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.4 8.4l3 3 6.2-6.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        btn.append(check)
      }
    } else if (item.icon) {
      const ico = document.createElement('span')
      ico.className = 'sheet-item-ico'
      ico.innerHTML = item.icon
      const t = document.createElement('span')
      t.className = 'sheet-item-label'
      t.textContent = item.label
      btn.append(ico, t)
    } else {
      btn.textContent = item.label
    }
    /* 行内展开（会话卡的「更多」）：点一下就在这张卡里多铺几行，不另开一层 */
    if (item.expand) {
      btn.classList.add('has-tail')
      const tail = document.createElement('span')
      tail.className = 'sheet-item-tail'
      tail.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 10.5 12 14l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      btn.append(tail)
      const sub = document.createElement('div')
      sub.className = 'sheet-sub'
      sub.hidden = true
      btn.addEventListener('click', () => {
        const open = sub.hidden
        if (open && !sub.childElementCount) {
          for (const one of item.expand()) sub.append(sheetSubItem(one))
        }
        sub.hidden = !open
        btn.classList.toggle('is-open', open)
      })
      sheet.append(btn, sub)
      continue
    }
    btn.addEventListener('click', () => {
      closeSheet()
      item.onClick?.()
    })
    sheet.append(btn)
  }
  // 清单还在路上：按 is-rich 行的高度铺骨架，数据回来原地替换，弹层不会先矮后跳
  for (let i = 0; i < (opts.skeleton || 0); i += 1) {
    const sk = document.createElement('div')
    sk.className = 'sk-sheet'
    sk.innerHTML = '<div class="sk sk-line"></div><div class="sk sk-line"></div>'
    sheet.append(sk)
  }
  $('sheet-mask').hidden = false
}

function closeSheet() { $('sheet-mask').hidden = true }

/** 行内展开出来的二级行：跟一级同一套图标 + 文字，只是缩进一级 */
function sheetSubItem(item) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'sheet-item is-icon is-sub' + (item.danger ? ' danger' : '')
  if (item.icon) {
    const ico = document.createElement('span')
    ico.className = 'sheet-item-ico'
    ico.innerHTML = item.icon
    btn.append(ico)
  }
  const t = document.createElement('span')
  t.className = 'sheet-item-label'
  t.textContent = item.label
  btn.append(t)
  btn.addEventListener('click', () => {
    closeSheet()
    item.onClick?.()
  })
  return btn
}

$('sheet-mask').addEventListener('click', (e) => {
  if (Date.now() - sheetOpenedAt < 320) return
  if (e.target === $('sheet-mask')) closeSheet()
})

/* 题型面板（§264）：点遮罩收起；选项、发送、填空回车都在面板这一层接，
   时间线那一步只负责「去选择」 */
$('ask-mask').addEventListener('pointerdown', (e) => {
  if (Date.now() - askOpenedAt < 220) return
  if (e.target === $('ask-mask')) closeAskSheet()
})
$('ask-sheet').addEventListener('click', (e) => handleAskClick(e))
// 左右滑翻题：这一层吃掉横滑，抽屉那边同一时间点已经让路（见 beginAt）
$('ask-sheet').addEventListener('pointerdown', (e) => askSwipeStart(e), { passive: true })
$('ask-sheet').addEventListener('pointermove', (e) => askSwipeMove(e), { passive: false })
$('ask-sheet').addEventListener('pointerup', () => askSwipeEnd())
$('ask-sheet').addEventListener('pointercancel', () => askSwipeEnd())
$('ask-sheet').addEventListener('input', (e) => {
  const input = e.target.closest?.('.ask-input')
  if (input) handleAskInput(input, false)
})
$('ask-sheet').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return
  const input = e.target.closest?.('.ask-input')
  if (!input) return
  e.preventDefault()
  handleAskInput(input, true)
})

/* 动作卡的遮罩：点空白处收掉。认 pointerdown 不认 click —— 长按抬手那一下浏览器会补一次
   click，落在刚出现的遮罩上会把卡自己关掉；新手指按下来的 pointerdown 才是真点击。 */
$('mmenu-mask').addEventListener('pointerdown', (e) => {
  if (Date.now() - mmenuOpenedAt < 200) return
  if (e.target === $('mmenu-mask')) closeMessageMenu()
})

/* ══════════════════════════════ 输入与语音 */

const ICON_SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ICON_STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="3" fill="currentColor"/></svg>'

/** 发送键三态：空输入且没附件时灰、有字/有附件绿、生成中变停止
 *  灰态只改样式不 disable：安卓上被 disable 的按钮连云输入法那一下"失焦提交"都吃不到，
 *  表现就是怎么点都点不动。空输入点它由 sendNow() 自己忽略。 */
/* 上一次写进 DOM 的发送键状态。安卓 WebView 在组词期间一旦发现焦点附近的 DOM 被替换，
   就会重启输入法连接，组好的字直接落到末尾（真机症状：光标放中间，字还是加在最后）。
   所以这里只在状态真的变了才动 DOM，别每敲一个字就把图标整个重建一遍。 */
const SEND_DOM = { stop: null, off: null, label: '' }

function syncSend() {
  const btn = $('btn-send')
  const stop = Boolean(S.streaming)
  if (SEND_DOM.stop !== stop) {
    SEND_DOM.stop = stop
    btn.classList.toggle('is-stop', stop)
    btn.innerHTML = stop ? ICON_STOP : ICON_SEND
  }
  const hasAttach = (S.attachments || []).some((a) => a.workspaceFileId || a.localId)
  // 组词中也算"有内容"：否则打拼音时键一直是灰的，看着像没反应
  const off = !stop && !$('input').value.trim() && !hasAttach && !S.ime
  if (SEND_DOM.off !== off) {
    SEND_DOM.off = off
    btn.classList.toggle('is-off', off)
    btn.setAttribute('aria-disabled', off ? 'true' : 'false')
  }
  const label = stop ? '停止生成' : '发送'
  if (SEND_DOM.label !== label) {
    SEND_DOM.label = label
    btn.setAttribute('aria-label', label)
  }
}

function stopTurn() {
  if (S.remoteRunId) {
    const runId = S.remoteRunId
    S.remoteRunId = null
    api(`/api/chat/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }).catch(() => { /* 下一轮对账 */ })
    clearInterval(S.pollTimer)
    S.pollTimer = 0
    S.streaming = false
    syncSend()
    toast('已停止')
    setTimeout(() => {
      if (S.sessionId) loadMessages(S.sessionId)
      loadSessions()
    }, 700)
    return
  }
  try { S.abort?.abort() } catch { /* ignore */ }
}

/* ── 输入框：原生 textarea ──
   这一轮把"脚本拥有输入框"这件事彻底拿掉：
     · 选区、光标、中文候选上屏全在浏览器自己的文本缓冲里，脚本只读不写；
     · 脚本一次都不写 #input 的 value，一次都不写它的 style.height；
     · 长高交给背后那层看不见的 .ed-mirror（同一段文字、同样的字号行高），textarea 用 grid
       贴在它上面铺满 —— 于是"长高"完全不经过裁剪输入框。
   安卓 WebView 里只要在打字过程中写了这两个属性之一，输入法连接就会重建，
   插入点被扔回内容末尾 ——「光标在中间，字却跑到最后」就是这么来的。 */

const GROW = { value: null, hasText: null, tall: null, fh: 0 }

function editorText(el = $('input')) { return el ? String(el.value ?? '') : '' }

function editorSelection(el = $('input')) {
  if (!el) return { a: 0, b: 0 }
  const a = typeof el.selectionStart === 'number' ? el.selectionStart : 0
  const b = typeof el.selectionEnd === 'number' ? el.selectionEnd : a
  return { a, b }
}

/* 失焦时设的落点先记着，聚焦那一下再落——直接 focus 会弹键盘，回填草稿不该弹 */
const EDITOR_PENDING = {
  of(el) { return el ? el.__caret || null : null },
  set(el, a, b) { if (el) el.__caret = { a, b } },
  clear(el) { if (el) delete el.__caret },
}

function setEditorSelection(el, a, b = a) {
  if (!el) return
  const len = editorText(el).length
  const s = Math.max(0, Math.min(a, len))
  const e = Math.max(s, Math.min(b, len))
  if (document.activeElement !== el) { EDITOR_PENDING.set(el, s, e); return }
  EDITOR_PENDING.clear(el)
  try { el.setSelectionRange(s, e) } catch { /* ignore */ }
}

/* ── 显示层（§135） ──
   两轮真机日志给出的结论一致：这台机器的输入法不派事件，把整段字直接写进 textarea 的编辑
   缓冲，并且一定写在缓冲末尾。任何"事后把字搬回插入点"的做法，都会先让人在末尾看见这段字、
   再跳回中间 —— §130 的 repairAppend、§134 的 500ms 兜底，都是这个可见的二次变化。
   所以换一条路：**输入框不再负责显示**。textarea 的字彩设成透明，只当输入法的接收器；
   用户看到的字全部由这一层按"我们记的插入点"画出来。输入法往缓冲末尾写多少都无所谓，
   写进来的内容被重新落位进模型，再从模型画到屏幕上 —— 错误的位置一次都不会上屏。
   顺带把光标和选区也自己画：原生 caret 跟缓冲走，正好是我们要藏的那一个。 */

const PAINT = { key: '' }

/** 把 layer 画成 value，插入点画在 at；ghost 是输入法正在合成、还没提交的那截 */
function paintLayer(layer, value, at, opts) {
  if (!layer) return
  const str = String(value ?? '')
  const len = str.length
  const fix = (n) => Math.max(0, Math.min(typeof n === 'number' && isFinite(n) ? n : 0, len))
  const pos = fix(at)
  const sel = opts?.sel || null
  const sa = sel ? fix(Math.min(sel.a, sel.b)) : 0
  const sb = sel ? fix(Math.max(sel.a, sel.b)) : 0
  const hasSel = sb > sa
  const ghost = String(opts?.ghost || '')
  const focused = Boolean(opts?.focused)
  // 末尾是换行时补一个不换行空格，否则最后那一行不占高
  const tail = str.endsWith('\n') ? '\u00a0' : ''
  const key = `${str}\u0000${pos}\u0000${hasSel ? sa + ':' + sb : ''}\u0000${ghost}\u0000${focused ? 1 : 0}`
  if (layer.__paintKey === key) return
  layer.__paintKey = key

  const cuts = [0, len, pos]
  if (hasSel) cuts.push(sa, sb)
  const xs = [...new Set(cuts)].sort((x, y) => x - y)
  const frag = document.createDocumentFragment()
  for (let i = 0; i < xs.length; i += 1) {
    const a = xs[i]
    if (a === pos) {
      if (ghost) {
        const g = document.createElement('span')
        g.className = 'm-ghost'
        g.textContent = ghost
        frag.append(g)
      }
      if (focused) {
        const c = document.createElement('span')
        c.className = 'm-caret'
        if (opts?.caretId) c.id = opts.caretId
        frag.append(c)
      }
    }
    const b = xs[i + 1]
    if (b === undefined || b <= a) continue
    const part = str.slice(a, b)
    if (hasSel && a >= sa && b <= sb) {
      const sp = document.createElement('span')
      sp.className = 'm-sel'
      sp.textContent = part
      frag.append(sp)
    } else {
      frag.append(document.createTextNode(part))
    }
  }
  if (tail) frag.append(document.createTextNode(tail))
  layer.replaceChildren(frag)
  syncLayerScroll(layer, opts?.from)
}

/** 到顶内部滚动时，显示层跟着滚，不然字会被切在半空 */
function syncLayerScroll(layer, from) {
  if (!layer) return
  const el = from || (layer.id === 'ef-mirror' ? $('ef-input') : $('input'))
  if (!el) return
  const top = el.scrollTop || 0
  if (layer.__scroll === top) return
  layer.__scroll = top
  layer.style.transform = top ? `translateY(${-top}px)` : ''
}

/** 输入法手里还没提交的那一截（缓冲比模型多出来的部分）——只在组词时画，位置给插入点 */
function bufferGhost(el, model) {
  const raw = String(el?.value ?? '')
  const base = String(model ?? '')
  if (!raw.startsWith(base)) return ''
  const extra = raw.slice(base.length)
  return extra.length > 40 ? extra.slice(-40) : extra
}

function paintMirror(value) {
  const el = $('input')
  const v = typeof value === 'string' ? value : EDIT.v
  const focused = Boolean(el) && document.activeElement === el
  const sel = focused ? editorSelection(el) : null
  paintLayer($('input-mirror'), v, EDIT.a, {
    focused,
    ghost: S.ime ? bufferGhost(el, v) : '',
    sel: sel && sel.b > sel.a ? sel : null,
    caretId: 'm-caret',
    from: el,
  })
}

function paintEf() {
  const el = $('ef-input')
  const focused = Boolean(el) && document.activeElement === el
  const sel = focused ? editorSelection(el) : null
  paintLayer($('ef-mirror'), EDIT_EF.v, EDIT_EF.a, {
    focused,
    ghost: S.ime ? bufferGhost(el, EDIT_EF.v) : '',
    sel: sel && sel.b > sel.a ? sel : null,
    caretId: 'm-caret-ef',
    from: el,
  })
  // 面板右下角的发送键跟着这一份字走（和底部输入框的规则一致：有字才亮）
  const sendBtn = $('ef-send')
  if (sendBtn) {
    const off = !String(EDIT_EF.v || '').trim()
    sendBtn.classList.toggle('is-off', off)
    sendBtn.setAttribute('aria-disabled', off ? 'true' : 'false')
  }
}

function paintEditor(el) {
  if (el && el.id === 'ef-input') paintEf()
  else paintMirror()
}

/** 空态：只切 .field 上的类给别处用；占位是 textarea 自己的 placeholder */
function paintEditorEmpty(el, value) {
  const field = $('field')
  if (!field) return
  const empty = !(typeof value === 'string' ? value : editorText(el)).trim()
  if (field.classList.contains('is-empty') !== empty) field.classList.toggle('is-empty', empty)
}

/** 整段替换（草稿回填、模板、重新编辑）：写完把光标放到 caret */
function editorSetText(el, text, caret) {
  if (!el) return
  const str = String(text ?? '')
  el.value = str
  const pos = Math.max(0, Math.min(typeof caret === 'number' ? caret : str.length, str.length))
  paintEditorEmpty(el, str)
  setEditorSelection(el, pos)
  if (el.id === 'ef-input') {
    EDIT_EF.v = str
    EDIT_EF.a = pos
    paintEf()
  } else {
    EDIT.v = str
    EDIT.a = pos
    paintMirror(str)
  }
  // 程序回填写完就把"守着光标"关掉：这时光标位置是我们自己定的，不该再被搬来搬去
  EDIT.want = -1
}

/** 在选区处插入纯文本（粘贴、Shift+回车都走这里），光标落在插入内容之后 */
function editorInsertText(el, text) {
  if (!el || !text) return
  // 先让缓冲和模型对齐，否则 setRangeText 的偏移是按缓冲算的，会错位
  reconcileSplice(el, EDIT)
  const { a, b } = editorSelection(el)
  try { el.setRangeText(text, a, b, 'end') }
  catch { el.value = editorText(el).slice(0, a) + text + editorText(el).slice(b) }
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Shift+回车的换行 */
function editorNewline(el) { editorInsertText(el, '\n') }

/* 兜底：万一还是出现"上屏那段被整段追加到末尾"，按快照挪回原位。
   只在最明确的一种错位上动手（合成前正文原样在前面、上屏那段整段挂在末尾），
   其它情况一律不碰 —— 猜错比不修更糟。 */
const IME = { pre: null, at: 0 }

function imeSnapshot() {
  const el = $('input')
  if (!el) return
  IME.pre = editorText(el)
  IME.at = editorSelection(el).a
}

function imeRepair(committed) {
  const el = $('input')
  if (!el || IME.pre === null) return false
  if (document.activeElement !== el) return false
  const pre = IME.pre
  const at = Math.max(0, Math.min(IME.at, pre.length))
  const now = editorText(el)
  IME.pre = now
  const text = typeof committed === 'string' ? committed : ''
  /* 不管改不改，先把"输入法这次到底怎么落字"记一行：前长度 | 记的插入点 | 后长度 | 上屏字数 | 形态
     tail  = 整段拼在旧值末尾（就是要防的那种）
     same  = 值没变（多半是空格/取消）
     other = 中间被替换过，账本不可信 */
  imeLog('ime-end', `${pre.length}|${at}|${now.length}|${text.length}|${now === pre + text ? 'tail' : now === pre ? 'same' : 'other'}`)
  // 账本可能落后（值被别处整段改过）：合成开始那一下的快照更可信，先对齐再落位
  if (EDIT.v !== pre) { EDIT.v = pre; EDIT.a = at }
  // §135 起，落位这件事统一交给 reconcileSplice：它按模型 + 插入点重排，不再依赖 e.data
  return reconcileSplice(el, EDIT)
}

/* ── 输入诊断 ──
   桌面 Chromium 用 CDP 造输入法合成，四种配置都对；真机上到底哪一步把插入点
   挪到末尾，只有设备自己知道。所以在这儿留一个环形记录：每次按键/合成/上屏都把
   「值长度 + 选区 + 是否在合成」记一行。
   两条硬要求：① 记在 document 的捕获阶段 —— 就算输入框节点被重建、元素上的监听没了，
   记录照样有；② 落到 localStorage —— App 被杀掉/重启也不会把现场丢掉。 */
const IME_LOG = []
const IME_LOG_KEY = 'eab.m.imeLog'
const IME_LOG_MAX = 80

/* 光标修补：常开，且没有开关。
   做法是按我们记下的光标去纠正浏览器行为（reassertCaret / caret-back / pre-align /
   repairAppend）。早期为了真机取证留过一个开关，现在已经收掉 —— 关掉它等于把手机端
   输入法落点交回 WebView，正是用户一直在报的问题，不允许被误关。 */
const IME_FIX_KEY = 'eab.m.imeFix'
let IME_FIX = true
function loadImeFix() {
  // 老版本可能在本机留下 "0"，这里清掉，之后不再读写这个键
  try { localStorage.removeItem(IME_FIX_KEY) } catch { /* 隐私模式 */ }
  IME_FIX = true
}
function setImeFix() {
  IME_FIX = true
  return true
}

let imeFlushTimer = 0
function imeFlush() {
  try { localStorage.setItem(IME_LOG_KEY, JSON.stringify(IME_LOG.slice(-IME_LOG_MAX))) } catch { /* 满/隐私模式 */ }
}
function imeFlushSoon() {
  if (imeFlushTimer) return
  imeFlushTimer = setTimeout(() => { imeFlushTimer = 0; imeFlush() }, 500)
}

function imeLog(ev, extra) {
  try {
    const el = $('input')
    const { a, b } = el ? editorSelection(el) : { a: 0, b: 0 }
    IME_LOG.push({
      t: Math.round(performance.now()),
      ev,
      a,
      b,
      len: el ? String(el.value ?? '').length : 0,
      ime: S.ime ? 1 : 0,
      d: typeof extra === 'string' ? extra.slice(0, 20) : '',
    })
    if (IME_LOG.length > IME_LOG_MAX) IME_LOG.shift()
    imeFlushSoon()
  } catch { /* 记录本身不该影响输入 */ }
}

/** 开机先把上一轮存下的记录接回来，并留一条 boot，好分清是哪一次运行 */
function loadImeLog() {
  try {
    const arr = JSON.parse(localStorage.getItem(IME_LOG_KEY) || '[]')
    if (Array.isArray(arr)) {
      const rows = arr.filter((r) => r && typeof r.ev === 'string').slice(-IME_LOG_MAX)
      IME_LOG.push(...rows)
    }
  } catch { /* ignore */ }
  imeLog('boot', `n=${IME_LOG.length}`)
}

/* 捕获阶段统一记：输入框节点怎么变都不影响这条通道 */
const IME_EVENTS = [
  'beforeinput', 'input', 'keydown', 'keyup', 'paste',
  'compositionstart', 'compositionupdate', 'compositionend',
  'pointerdown', 'pointerup', 'focusin', 'focusout', 'touchstart', 'touchend', 'click',
]
for (const ev of IME_EVENTS) {
  document.addEventListener(ev, (e) => {
    const t = e.target
    if (!t || t.id !== 'input') return
    imeLog(ev, e.inputType || e.key || '')
  }, true)
}
/* 插入前对齐 —— 把插入点按自己记的位置摆好，再让浏览器执行这次插入。
   这是唯一在"插入之前"动手的时机：等 input 事件到了再搬文本，输入法那边可能已经把
   合成区、候选框位置都按末尾算完了，搬回来还是会错位。只在值与我们记的完全一致时才对，
   不一致说明中间被别处改过，账本不可信，宁可不动。 */
document.addEventListener('beforeinput', (e) => {
  const el = $('input')
  if (!el || e.target !== el) return
  if (!IME_FIX) return
  if (S.ime || el.isComposing || !EDIT.v) return
  const type = String(e.inputType || '')
  if (!type.startsWith('insert')) return
  if (EDIT.a >= EDIT.v.length) return
  if (String(el.value ?? '') !== EDIT.v) return
  const { a } = editorSelection(el)
  if (a === EDIT.a) return
  try { el.setSelectionRange(EDIT.a, EDIT.a) } catch { return }
  imeLog('pre-align', `${a}>${EDIT.a}`)
}, true)

// 停在前台之外时也别把最后几条丢在内存里
window.addEventListener('pagehide', imeFlush)
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') imeFlush() })

/** 资源串就是这台手机到底跑着哪一版前端 */
function assetVer() {
  const src = document.querySelector('script[src*="app.js"], link[href*="app.css"]')
  const raw = src?.getAttribute('src') || src?.getAttribute('href') || ''
  return raw.includes('v=') ? raw.split('v=').pop() : '?'
}

function imeDiagText() {
  const el = $('input')
  const out = []
  out.push(`EAB 输入诊断 ${new Date().toISOString()}`)
  out.push(`资源 ${assetVer()} · 输入框 ${el ? el.tagName : '—'} · 显示层 镜像 · 壳 ${inShell() ? '是' : '否'}`)
  out.push(`UA ${navigator.userAgent}`)
  out.push(`会话 ${S.sessionId || '-'} · 焦点 ${document.activeElement ? document.activeElement.tagName : '-'}`)
  out.push(`记录 ${IME_LOG.length} 条 · 光标 ${EDIT.a}/${EDIT.v.length} · 缓冲 ${el ? String(el.value ?? '').length : 0} · 守位 ${EDIT.want < 0 ? '关' : EDIT.want} · 合成 ${S.ime ? '中' : '否'} · 修补 ${IME_FIX ? '开' : '关'}`)
  out.push('---- 事件（时长ms 名称 a/b 长度 ime 上屏内容）')
  if (IME_LOG.length < 3) out.push('（还没有输入记录：先在对话页点输入框打字或按回车，再回来复制）')
  for (const r of IME_LOG) out.push(`${r.t} ${r.ev} ${r.a}/${r.b} ${r.len} ${r.ime}${r.d ? ' ' + r.d : ''}`)
  return out.join('\n')
}

/** 复制一段文本：老 WebView 没有 clipboard API，退到隐藏 textarea */
async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text)
    toast(okMsg)
    return
  } catch { /* 往下走兜底 */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', 'readonly')
    ta.style.cssText = 'position:fixed;top:-200px;left:0;opacity:0'
    document.body.append(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    toast(okMsg)
  } catch { toast('复制失败，用数据线取日志') }
}

async function copyImeDiag() {
  await copyText(imeDiagText(), '诊断信息已复制')
}

/* 点按落点之后补一次选区通知：浏览器自己把光标放好了，但输入法那边可能还拿着
   点按之前的选区（在末尾）当合成区，于是拼音和候选都往末尾写 —— 英文直接按键走
   编辑命令不受影响，中文走输入法合成就错位，这正是「英文好了中文还错」的样子。
   把当前选区原样再设一次，等于手动补一遍 onSelectionChanged：值没变、高没变，
   不重建输入法连接，只让它把插入点挪到中途。 */
function reassertCaret(el) {
  if (!el || document.activeElement !== el || S.ime) return
  if (!IME_FIX) return
  /* 真机日志（§134）看得很清楚：一次点按会连来三次（pointerup / click / touchend 各补一帧），
     三次记录出来的 a/b 完全一样 —— 说明浏览器早就把光标放好了，我们这三遍"原样再设一次"
     只是在反复惊动 WebView 的选区同步，而紧跟着的 sel 记录显示输入法那边根本没跟着动。
     既然写它没用还可能有副作用，就一次都不写，只把账本对齐到浏览器的真实落点。 */
  const { a } = editorSelection(el)
  const v = String(el.value ?? '')
  if (a === EDIT.a && v === EDIT.v) return
  EDIT.v = v
  EDIT.a = Math.min(a, v.length)
  imeLog('reassert', `${a}`)
}

/* ── 光标位置跟踪 + 追加型插入的就地纠正 ──
   真机上报的现象是「光标在句中，新内容（中文候选、回车换行）却整段挂到末尾」。
   拆开看只有两种可能：值被追加到了末尾，或者先被挪到末尾再追加。两种都长成同一个样子
   —— `新值 = 旧值 + 新增`，而旧值里的光标不在末尾。
   所以这里自己记一份「上一拍的值 + 光标」。只要某次插入是"纯追加"、而记录的光标在中间，
   就按记录的位置把这段新增搬回去。不依赖输入法给不给 composition、给不给 keydown。 */
const EDIT = { v: '', a: 0, want: -1 }

function editSync(el = $('input')) {
  if (!el) return
  EDIT.v = String(el.value ?? '')
  const { a } = editorSelection(el)
  EDIT.a = Math.max(0, Math.min(a, EDIT.v.length))
}

/** 缓冲里的变化按"用户的光标在哪"重新落位；返回是否动过。
    缓冲是输入法的地盘：它可能把整段字写到末尾（真机上就是这样），也可能在中间照常插入。
    所以先做一次公共前后缀差分，拿到"哪一段被换成了什么"，再看这段变化是不是贴着整段末尾：
    贴着末尾、而账本光标在中间 —— 那是输入法按自己的插入点写的，按账本光标落；
    其余情况就是用户在自己点的位置真编辑，原位落。
    注意：只在缓冲内容真的不对时才写回 value —— 光标本来就在末尾时，缓冲本来是对的，
    一次都不该写（打字期间写 value 会重建输入法连接，这是 §125 起就确认过的事实）。 */
let RECONCILING = false
function reconcileSplice(el, ed) {
  if (!el || !ed || !IME_FIX || RECONCILING) return false
  const raw = String(el.value ?? '')
  const model = String(ed.v ?? '')
  if (raw === model) return false
  // 组词期间不动：这时缓冲里的字还在输入法手里，搬它会把合成区搞乱
  if (S.ime || el.isComposing) { paintEditor(el); return false }
  const min = Math.min(raw.length, model.length)
  let p = 0
  while (p < min && raw.charCodeAt(p) === model.charCodeAt(p)) p += 1
  let s = 0
  while (s < min - p && raw.charCodeAt(raw.length - 1 - s) === model.charCodeAt(model.length - 1 - s)) s += 1
  const added = raw.slice(p, raw.length - s)
  const removed = model.slice(p, model.length - s)
  if (!added && !removed) return false
  const tail = s === 0 && p === min
  /* 变化不在末尾：说明这次编辑已经被浏览器/程序放在了正确位置（整段回填、粘贴、输入法替换
     合成区），缓冲就是事实，认账即可，绝不搬字 —— 搬了反而会串行。 */
  if (!tail) {
    ed.v = raw
    const sel = typeof el.selectionStart === 'number' ? el.selectionStart : raw.length
    ed.a = Math.max(0, Math.min(sel, raw.length))
    RECONCILING = true
    try {
      imeLog('adopt', `${p}|+${added.length}|-${removed.length}`)
      if (el.id === 'input') {
        paintMirror(raw)
        paintEditorEmpty(el, raw)
        autoGrow()
      } else {
        paintEditor(el)
      }
    } finally {
      RECONCILING = false
    }
    return true
  }
  const caret = Math.max(0, Math.min(ed.a, model.length))
  let at = p
  if (tail && caret < model.length) at = Math.max(0, caret - removed.length)
  const next = model.slice(0, at) + added + model.slice(at + removed.length)
  ed.v = next
  ed.a = at + added.length
  RECONCILING = true
  try {
    if (next !== raw) {
      el.value = next
      try { el.setSelectionRange(ed.a, ed.a) } catch { /* 个别 WebView 在合成中被拒 */ }
    }
    imeLog('splice', `${p}|+${added.length}|-${removed.length}@${at}${tail ? '|tail' : ''}`)
    if (el.id === 'input') {
      paintMirror(next)
      paintEditorEmpty(el, next)
      autoGrow()
    } else {
      paintEditor(el)
    }
  } finally {
    RECONCILING = false
  }
  return true
}

/** 老调用点（input / compositionend）继续可用，落位逻辑已经统一到 reconcileSplice */
function repairAppend() { return reconcileSplice($('input'), EDIT) }

/** 同一套逻辑也给全屏编辑框用，两处行为保持一致 */
function repairAppendFor(el, ed) { return reconcileSplice(el, ed) }

/** 兼容层：老调用点仍按 textarea 的写法用（value / selectionStart / setRangeText 都是原生的） */
function installEditorShim(el) {
  if (!el) return
  paintMirror(editorText(el))
  paintEditorEmpty(el, editorText(el))
  editSync(el)
}

/* 往输入框里写字只走这两个入口。直接 el.value = x 在 WebView 里会把光标甩到末尾，
   就会出现「光标明明在最前面，打完字却跑到最后」这一类问题。 */
function composerWrite(text, caret) {
  const el = $('input')
  if (!el) return
  const str = String(text ?? '')
  const at = typeof caret === 'number' ? caret : str.length
  editorSetText(el, str, at)
  GROW.value = str
  autoGrow()
  syncSend()
}

/** 插在光标处（有选区就替换选区），光标落在插入内容之后 */
function composerInsert(text) {
  const el = $('input')
  if (!el || !text) return
  reconcileSplice(el, EDIT)
  const { a, b } = editorSelection(el)
  const cur = EDIT.v
  const head = cur.slice(0, a)
  // 只有两侧都是英文/数字时才补空格：中文句子中间插话不该被塞进空格
  const gap = /[A-Za-z0-9]$/.test(head) && /^[A-Za-z0-9]/.test(text) ? ' ' : ''
  const insert = gap + text
  composerWrite(head + insert + cur.slice(b), a + insert.length)
}

/* 只刷新状态：空态类、发送键、镜像层。组词期间一个类都不切 —— 合成中途换样式
   同样会让安卓重建输入法连接，这就是前面几轮一直没根治的那条路径。 */
/* 显示层该画哪一份字：默认画模型；但如果缓冲被整体改过（程序回填、草稿装载），
   缓冲就是事实，先认账再画，别让屏幕上留着上一份。末尾形态的差异交给 reconcileSplice。 */
function composerTruth() {
  const el = $('input')
  const raw = String(el?.value ?? '')
  const model = String(EDIT.v ?? '')
  if (raw === model) return model
  if (raw && model && (raw.startsWith(model) || model.startsWith(raw))) return model
  EDIT.v = raw
  const sel = typeof el.selectionStart === 'number' ? el.selectionStart : raw.length
  EDIT.a = Math.max(0, Math.min(sel, raw.length))
  return raw
}

function autoGrow() {
  const el = $('input')
  const value = editorText(el)
  GROW.value = value
  /* 显示层永远画模型（EDIT.v），不画缓冲 —— 缓冲里可能正挂着输入法写错的尾巴。
     组词期间也必须画：不画的话用户打拼音时屏幕上一片空白。 */
  const shown = composerTruth()
  paintMirror(shown)
  paintEditorEmpty(el, shown)
  const hasText = Boolean(String(shown || '').trim())
  if (!S.ime && GROW.hasText !== hasText) {
    GROW.hasText = hasText
    $('field').classList.toggle('has-text', hasText)
  }
  // §232 输入区折到第二行（或收回一行）会把消息区挤矮：贴着底的人跟着往下走一步
  const fh = $('field')?.offsetHeight || 0
  if (GROW.fh !== fh) {
    const grew = Math.max(0, fh - (GROW.fh || 0))
    GROW.fh = fh
    if (grew > 0) keepBottomAfterResize(grew)
  }
  // §277 写到第三行（超过两行）才露「放大」入口：一行 22 行高 + 上下各 8 内边距 = 38，
  // 两行 60，所以 60 以上才算「超过两行」。只切类改不透明度，宽度高度都不动。
  const tall = !S.ime && (el?.offsetHeight || 0) > 60
  if (GROW.tall !== tall) {
    GROW.tall = tall
    $('field').classList.toggle('is-tall', tall)
  }
  syncSend()
}

/* ── 全屏编辑：长文本在整屏里写 ──
   输入框只有 132px，写长段落时看不到全貌。点右上角浮出来的放大键进整屏，
   顶部只有「完成」，写完一次回填；回填走 composerWrite，光标保持。
   整屏这一层也是原生 textarea，和输入框共用同一套"追加型插入纠正"。 */
const EF = { open: false }
const EDIT_EF = { v: '', a: 0, want: -1 }

function openExpand() {
  const src = $('input')
  if (!src || EF.open) return
  EF.open = true
  const t = $('ef-input')
  // 进整屏前先把缓冲对齐：屏幕上写的就是模型，整屏里也从模型开始
  reconcileSplice(src, EDIT)
  const at = EDIT.a
  t.value = EDIT.v
  EDIT_EF.v = EDIT.v
  EDIT_EF.a = Math.min(at, EDIT_EF.v.length)
  $('ef').hidden = false
  paintEf()
  $('field').classList.remove('is-focus')
  t.focus({ preventScroll: true })
  try { t.setSelectionRange(EDIT_EF.a, EDIT_EF.a) } catch { /* ignore */ }
  paintEf()
  imeLog('expand-open', `${EDIT_EF.a}`)
}

function closeExpand(apply = true) {
  if (!EF.open) return
  EF.open = false
  const t = $('ef-input')
  // 回填的是模型，不是缓冲：缓冲末尾可能还挂着一截输入法写错的字
  reconcileSplice(t, EDIT_EF)
  const text = EDIT_EF.v
  const pos = EDIT_EF.a
  $('ef').hidden = true
  if (apply) {
    composerWrite(text, pos)
    const el = $('input')
    el.focus({ preventScroll: true })
    try { el.setSelectionRange(pos, pos) } catch { /* ignore */ }
    editSync(el)
    paintMirror(EDIT.v)
  }
  imeLog('expand-close', apply ? 'apply' : 'drop')
  $('field').classList.toggle('is-focus', document.activeElement === $('input'))
}

/** 面板里的发送：先落位，再回填，发出去（面板同时收起，和豆包一样一次点完） */
function efSend() {
  if (!EF.open) return
  reconcileSplice($('ef-input'), EDIT_EF)
  if (!String(EDIT_EF.v || '').trim()) return
  closeExpand(true)
  sendNow()
}

/* ── 语音输入：边说边转 ──
   录音走 AudioContext 取 PCM（48k → 16k、单声道、16bit WAV），边说边切段送
   /api/chat/transcribe，结果按序插进输入框——说话的时候字就往上走，说完直接点发送。
   为什么不用 MediaRecorder：webm/opus 只有第一片带头，后面的分片单独解不出来，
   只能等整段录完才有可识别的音频，那就还是"说完才开始转"。
   段的长度：第一段 1.2s（先出声）、之后 2.4s（够长才认得准）。
   取消：已经落进输入框的字是用户自己的字，留着；还在队列里和在路上的段一律丢掉。 */
const VOICE_MIN_MS = 600
const VOICE_MAX_MS = 60_000
const VOICE_SEG_FIRST_MS = 1200
const VOICE_SEG_MS = 2400
const VOICE_TAIL_MS = 500
const VOICE_RATE = 16000
const V = {
  stream: null, ctx: null, src: null, node: null, mute: null,
  buf: [], bufLen: 0, segLen: 0, rate: 48000,
  q: [], sending: false, got: 0, errs: 0, last: '',
  rec: false, clickAt: 0, startedAt: 0, timer: 0, busy: false, discard: false, stopping: false, autoSend: false,
  // 电平：面板底下那排小竖条跟着音量走（levels 是最近若干帧的滚动窗口）
  level: 0, levels: [], raf: 0,
}

function voiceSupported() {
  const AC = window.AudioContext || window.webkitAudioContext
  return Boolean(AC) && Boolean(navigator.mediaDevices?.getUserMedia)
}

/** 录音能力 + 服务端转写模型都在，才亮麦克风。目录没取到时也先不亮，免得给个点了报错的按钮 */
function voiceReady() {
  if (!voiceSupported()) return false
  if (!S.catalog) return false
  return Boolean(S.catalog.transcribe?.available)
}

function syncVoice() {
  const mic = $('btn-mic')
  if (mic) mic.hidden = !voiceReady()
  // §297 没有转写就没有通话：这颗键跟麦克风同一套判断，键在就说明这条路真能走通
  const call = $('btn-chat-call')
  if (call) call.hidden = !voiceReady()
}

/* ── 语音态（§270）：豆包那种「点麦克风 → 输入行换成按住说话 → 按下去录、松开转写」。
   以前是点一下开录、再点一下停，绿色状态条浮在输入框上面；现在状态就长在输入行里。 */
const VOICEFORM = { on: false, holding: false, stopWhenReady: false, cancel: false, discardOnStop: false, startY: 0, pid: null }

/** 上滑取消的距离：划够 64px 算取消，退回 40px 以内才算接着说（留 24px 抖动余量） */
const VOICE_CANCEL_ON = 64
const VOICE_CANCEL_OFF = 40

function syncVoiceMode() {
  const field = $('field')
  if (!field) return
  field.classList.toggle('is-voice', VOICEFORM.on)
  const talk = $('hold-talk')
  if (talk) talk.hidden = !VOICEFORM.on
  const kb = $('btn-kb')
  if (kb) kb.hidden = !VOICEFORM.on
}

function enterVoiceMode() {
  if (V.rec || V.busy) return
  if (!voiceReady()) return
  // 先收键盘再换行：输入区被换掉时还挂着输入法连接，安卓会把它当成一次重排
  const input = $('input')
  if (input) input.blur()
  VOICEFORM.on = true
  syncVoiceMode()
  setVoiceBar(null)
}

function exitVoiceMode() {
  if (!VOICEFORM.on) return
  VOICEFORM.on = false
  syncVoiceMode()
  $('input')?.focus()
  // 输入框刚从 display:none 回来，高度要重新量一次，别让下一行字把它挤歪
  requestAnimationFrame(() => autoGrow())
}

function holdStart() {
  if (V.rec || V.busy) return
  VOICEFORM.holding = true
  VOICEFORM.stopWhenReady = false
  VOICEFORM.cancel = false
  VOICEFORM.discardOnStop = false
  // getUserMedia 是异步的：手指抬起来时可能还没开始录，这时记一笔，等它真开录再收
  void startVoice()
}

function holdEnd() {
  if (!VOICEFORM.holding) return
  VOICEFORM.holding = false
  VOICEFORM.pid = null
  const cancel = VOICEFORM.cancel
  VOICEFORM.cancel = false
  if (V.rec) { stopVoice(cancel); return }
  // 还在等权限/预热就划走了：记两笔，等它真开录时立刻按"取消"收掉
  VOICEFORM.stopWhenReady = true
  VOICEFORM.discardOnStop = cancel
}

/** 上滑到取消区 / 退回取消区：面板换文案换底色 */
function setCancelArm(on) {
  if (!V.rec) return
  if (VOICEFORM.cancel === on) return
  VOICEFORM.cancel = on
  const panel = $('rec-panel')
  if (panel) panel.classList.toggle('is-cancel', on)
  const hint = $('rec-hint')
  if (hint) hint.textContent = on ? '松开取消' : '松手发送，上移取消'
}

function voiceClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * 录音面板：录音时整张输入卡换成一块牌，中间一句「松手发送，上移取消」，底下排电平条。
 * 面板自己不吃指针（手指还压在下面那格「按住说话」上），只负责好看。
 */
function setVoiceBar(state) {
  const panel = $('rec-panel')
  const bar = $('voice-bar')
  const field = $('field')
  const hint = $('rec-hint')
  if (state === 'rec') {
    if (panel) { panel.hidden = false; panel.classList.toggle('is-cancel', VOICEFORM.cancel) }
    if (bar) { bar.hidden = false; bar.classList.remove('is-busy') }
    if (hint) hint.textContent = VOICEFORM.cancel ? '松开取消' : '松手发送，上移取消'
    if ($('voice-state')) $('voice-state').textContent = '正在听…'
    field.classList.add('is-rec')
    $('btn-mic').classList.add('is-live')
    return
  }
  if (state === 'busy') {
    // 转写中只留一句话，不再报计时；麦克风也不再是「正在听」的绿
    if (panel) { panel.hidden = false; panel.classList.remove('is-cancel') }
    if (bar) { bar.hidden = true; bar.classList.add('is-busy') }
    if (hint) hint.textContent = '转写中…'
    if ($('voice-state')) $('voice-state').textContent = '转写中…'
    if ($('voice-t')) $('voice-t').textContent = '—'
    $('btn-mic').classList.remove('is-live')
    return
  }
  if (panel) { panel.hidden = true; panel.classList.remove('is-cancel') }
  if (bar) { bar.hidden = true; bar.classList.remove('is-busy') }
  if (hint) hint.textContent = '松手发送，上移取消'
  field.classList.remove('is-rec')
  $('btn-mic').classList.remove('is-live')
  if ($('voice-state')) $('voice-state').textContent = ''
  if ($('voice-t')) $('voice-t').textContent = '0:00'
}

const REC_BARS = 24

function buildRecBars() {
  const box = $('rec-bars')
  if (!box || box.childElementCount) return
  for (let i = 0; i < REC_BARS; i += 1) box.append(document.createElement('i'))
}

/** 每帧把这一帧的响度推进滚动窗口，最右那根永远是最新的 */
function startRecBars() {
  buildRecBars()
  const box = $('rec-bars')
  if (!box) return
  stopRecBars()
  const step = () => {
    if (!V.rec) return
    V.levels.push(V.level || 0)
    while (V.levels.length > REC_BARS) V.levels.shift()
    const bars = box.children
    for (let i = 0; i < bars.length; i += 1) {
      const v = V.levels[V.levels.length - bars.length + i] || 0
      bars[i].style.height = `${(3 + Math.min(1, v) * 22).toFixed(1)}px`
    }
    V.raf = requestAnimationFrame(step)
  }
  V.raf = requestAnimationFrame(step)
}

function stopRecBars() {
  if (V.raf) cancelAnimationFrame(V.raf)
  V.raf = 0
  V.levels.length = 0
  const box = $('rec-bars')
  if (box) for (const bar of box.children) bar.style.height = '3px'
}

/** 收麦克风：断节点、停音轨、关 AudioContext（不关的话状态栏的录音指示灯一直亮着）。
    keep：通话中麦克风常开，只靠 V.rec 门控采集，轨道和节点都留着，下一句直接接着听 */
function voiceStopNodes(keep) {
  if (keep && V.stream) return
  try { V.node?.disconnect() } catch { /* ignore */ }
  try { V.mute?.disconnect() } catch { /* ignore */ }
  try { V.src?.disconnect() } catch { /* ignore */ }
  for (const track of V.stream?.getTracks?.() || []) {
    try { track.stop() } catch { /* ignore */ }
  }
  const ctx = V.ctx
  V.stream = null
  V.ctx = null
  V.src = null
  V.node = null
  V.mute = null
  if (ctx && ctx.state !== 'closed') {
    try { void ctx.close() } catch { /* ignore */ }
  }
}

async function transcribeVoice(blob) {
  const dataUrl = await blobToDataUrl(blob)
  const out = await api('/api/chat/transcribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dataUrl }),
  })
  return String(out?.text || '').trim()
}

/** Float32 任意采样率 → 16k 单声道 16bit WAV。降采样用盒式平均，不做插值——语音识别够用 */
function voiceWav(samples, rate) {
  let mono = samples
  if (rate !== VOICE_RATE) {
    const ratio = rate / VOICE_RATE
    const n = Math.max(1, Math.floor(samples.length / ratio))
    mono = new Float32Array(n)
    for (let i = 0; i < n; i += 1) {
      const from = Math.floor(i * ratio)
      const to = Math.min(samples.length, Math.floor((i + 1) * ratio))
      let sum = 0
      for (let j = from; j < to; j += 1) sum += samples[j]
      mono[i] = sum / Math.max(1, to - from)
    }
  }
  const bytes = 44 + mono.length * 2
  const ab = new ArrayBuffer(bytes)
  const dv = new DataView(ab)
  const ascii = (at, s) => { for (let i = 0; i < s.length; i += 1) dv.setUint8(at + i, s.charCodeAt(i)) }
  ascii(0, 'RIFF')
  dv.setUint32(4, bytes - 8, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, 1, true)
  dv.setUint32(24, VOICE_RATE, true)
  dv.setUint32(28, VOICE_RATE * 2, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  ascii(36, 'data')
  dv.setUint32(40, mono.length * 2, true)
  let at = 44
  for (let i = 0; i < mono.length; i += 1) {
    const v = Math.max(-1, Math.min(1, mono[i]))
    dv.setInt16(at, v < 0 ? v * 0x8000 : v * 0x7fff, true)
    at += 2
  }
  return new Blob([ab], { type: 'audio/wav' })
}

/** 从缓冲头部取走 n 个样本 */
function voiceTake(n) {
  const out = new Float32Array(n)
  let at = 0
  while (at < n && V.buf.length) {
    const head = V.buf[0]
    const need = n - at
    if (head.length <= need) {
      out.set(head, at)
      at += head.length
      V.bufLen -= head.length
      V.buf.shift()
    } else {
      out.set(head.subarray(0, need), at)
      V.buf[0] = head.subarray(need)
      V.bufLen -= need
      at += need
    }
  }
  return out
}

/** 切出 ms 毫秒的音频（不够就这么长），没有内容时返回 null */
function voiceCut(ms) {
  const want = Math.round(V.rate * (ms / 1000))
  const n = Math.min(V.bufLen, want)
  if (n <= 0) return null
  const blob = voiceWav(voiceTake(n), V.rate)
  // 第一段出完就换成正常长度：开头要快，后面要准
  V.segLen = Math.round(V.rate * (VOICE_SEG_MS / 1000))
  return blob
}

function enqueueVoice(blob) {
  if (!blob) return
  V.q.push(blob)
  void drainVoice()
}

/** 队列串行发：并发发虽然快，但回来是乱序的，字就会接错位置 */
async function drainVoice() {
  if (V.sending) return
  V.sending = true
  try {
    while (V.q.length) {
      if (V.discard) { V.q.length = 0; break }
      const blob = V.q.shift()
      let text = ''
      try {
        text = await transcribeVoice(blob)
      } catch (err) {
        V.errs += 1
        // 连挂三段就别再堆请求了：网络真断了，继续说只会更乱
        if (V.errs >= 3) {
          toast(err?.message || '转写失败')
          V.discard = true
          V.q.length = 0
          break
        }
        continue
      }
      if (V.discard) break
      if (!text) continue
      // 段与段之间没说话时，模型会把上一句再吐一遍，别插第二遍
      if (text === V.last) continue
      V.last = text
      V.got += 1
      composerInsert(text)
      if (CALL.on) setCallLine(text)
    }
  } finally {
    V.sending = false
    if (V.stopping && !V.q.length) endVoice()
  }
}

function voiceTick() {
  if (!V.rec) return
  const from = V.startedAt || V.clickAt
  if (from) $('voice-t').textContent = voiceClock(Date.now() - from)
  if (V.bufLen >= V.segLen) {
    const loud = (V.peak || 0) >= 0.06
    V.peak = 0
    const blob = voiceCut(V.segLen / V.rate * 1000)
    // 通话里没人说话的那几秒不往转写递：既白花钱，识别结果也会莫名跳字
    if (blob && (!CALL.on || loud)) enqueueVoice(blob)
  }
  // 到上限自动收口，避免用户忘了停、一直录下去
  if (V.startedAt && Date.now() - V.startedAt >= VOICE_MAX_MS) stopVoice(false)
}

/**
 * 原生桥（只有壳里有）：MainActivity.installJsBridge() 注入 window.eabNative。
 * 麦克风状态查原生，是因为 WebView 的 getUserMedia 只会回一个笼统的 NotAllowedError，
 * 分不清"还没问过"和"被永久拒绝"，而这两种情况该给的引导完全不同。
 */
function nativeShell() {
  const api = window.eabNative
  return api && typeof api.micState === 'function' ? api : null
}
function micState() {
  try { return nativeShell()?.micState() || '' } catch { return '' }
}
/** 从系统设置页回来时给一句确认（不自动开始录音，免得用户还没准备就被录） */
let micBackFromSettings = false

function openMicGuide(state) {
  const denied = state === 'denied'
  const items = []
  if (nativeShell()) {
    items.push({
      label: '去系统设置打开麦克风',
      desc: denied ? '应用详情 → 权限 → 麦克风 → 使用应用时允许' : '在系统弹窗里选「允许」',
      onClick: () => {
        micBackFromSettings = true
        try { window.eabNative.openAppSettings() } catch { /* ignore */ }
      },
    })
  }
  items.push({ label: '再试一次', onClick: () => startVoice() })
  items.push({ label: '取消', cancel: true })
  openSheet(items)
}

async function startVoice() {
  if (V.busy || V.rec) return
  // 壳里先问原生：被永久拒绝时系统不会再弹窗，直接点下去只会静默失败，不如直接给出口
  if (micState() === 'denied') {
    openMicGuide('denied')
    return
  }
  const AC = window.AudioContext || window.webkitAudioContext
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    })
  } catch (err) {
    const name = err?.name || ''
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      openMicGuide(micState() === 'denied' ? 'denied' : 'prompt')
    } else if (name === 'NotReadableError' || name === 'AbortError') {
      toast('麦克风被别的应用占着，关掉再试')
    } else if (name === 'NotFoundError') {
      toast('这台设备没有可用的麦克风')
    } else {
      toast('没拿到麦克风权限')
    }
    return
  }
  try {
    const ctx = new AC()
    // 安卓 WebView 里新建的 AudioContext 常常是 suspended，必须在这条点击手势里唤醒
    if (ctx.state === 'suspended') await ctx.resume()
    const src = ctx.createMediaStreamSource(stream)
    const node = ctx.createScriptProcessor(4096, 1, 1)
    const mute = ctx.createGain()
    // 只为了让节点被驱动，不出声（否则就是对讲机自激）。
    // 这里必须是极小但非 0：增益恰好等于 0 时，Chromium 会把这条整支当静音剪掉，
    // scriptProcessor 一次回调都不来 —— 录音看着在走，实际一个采样都没收到。
    mute.gain.value = 0.0001
    node.onaudioprocess = (event) => {
      if (!V.rec) return
      // 计时从"真收到第一块音频"开始：设备预热要一两百毫秒，拿点击那一刻计时会把尾巴算长
      if (!V.startedAt) V.startedAt = Date.now()
      const data = event.inputBuffer.getChannelData(0)
      V.buf.push(new Float32Array(data))
      V.bufLen += data.length
      // 顺手量一下这块的响度，喂给面板底下那排电平条（抽样求和就够，别整块平方和）
      let power = 0
      let picked = 0
      for (let i = 0; i < data.length; i += 16) { power += data[i] * data[i]; picked += 1 }
      const rms = Math.sqrt(power / Math.max(1, picked))
      V.level = Math.min(1, rms * 7)
      V.peak = Math.max(V.peak || 0, V.level)
    }
    src.connect(node)
    node.connect(mute)
    mute.connect(ctx.destination)
    V.stream = stream
    V.ctx = ctx
    V.src = src
    V.node = node
    V.mute = mute
    V.rate = ctx.sampleRate || 48000
  } catch {
    try { stream.getTracks().forEach((t) => t.stop()) } catch { /* ignore */ }
    toast('这台设备录不了音')
    return
  }
  V.rec = true
  V.clickAt = Date.now()
  V.startedAt = 0
  V.segLen = Math.round(V.rate * (VOICE_SEG_FIRST_MS / 1000))
  V.buf = []
  V.bufLen = 0
  V.q = []
  V.got = 0
  V.errs = 0
  V.last = ''
  V.discard = false
  V.stopping = false
  V.autoSend = false
  V.peak = 0
  setVoiceBar('rec')
  $('voice-t').textContent = '0:00'
  clearInterval(V.timer)
  V.timer = setInterval(voiceTick, 200)
  startRecBars()
  // 手指在系统权限弹窗/设备预热期间就抬起来了：这段照样按"说完一句"收口
  if (VOICEFORM.stopWhenReady) {
    VOICEFORM.stopWhenReady = false
    const drop = VOICEFORM.discardOnStop
    VOICEFORM.discardOnStop = false
    stopVoice(drop)
  }
}

function endVoice() {
  const got = V.got
  const discard = V.discard
  const auto = V.autoSend
  V.busy = false
  V.stopping = false
  V.discard = false
  V.autoSend = false
  V.q.length = 0
  V.buf = []
  V.bufLen = 0
  setVoiceBar(null)
  if (!discard && !got && !CALL.on) toast('没听清，再说一次')
  // 说完就发：转写一路把字打进输入框（让人看得见在认什么），收口后直接发出去，不再让用户点一次
  if (!discard && got) {
    // 通话里不切回输入卡（那会把键盘顶起来），发完直接等这一轮的回答
    if (CALL.on) {
      /* §291 摄像头开着就抓一帧跟着这句话一起发：双工那条路在 duplexAsk 里抓，
         退到自动轮次（服务端没配语音模型）也得有画面，不然同一个按钮两边表现不一样。
         §295 这一帧挂在「这一条」上（S.liveFrame），不进附件条：附件条和消息气泡都会把它画出来，
         豆包那边的对话里是不留截图的 */
      void (async () => {
        const shot = await callShot().catch(() => null)
        if (!CALL.on) return
        if (!S.streaming) {
          S.liveFrame = shot || null
          sendNow()
        }
      })()
      callAfterSend()
    } else {
      exitVoiceMode()
      // 正在回答时不硬发：sendNow 在流式里等于「停下这一轮」，会把上一句的回答掐掉，字就留在框里
      if (!auto && !S.streaming) sendNow()
    }
  }
  // 录音/转写途中点了发送：收完这段就直接发出去，不用再点一次
  if (auto) sendNow()
  // 通话里这一轮没听出东西（太短/没声）：别停在那儿，接着听
  if (CALL.on && !CALL.muted && !got) void callListen()
}

function stopVoice(discard) {
  if (discard) { V.discard = true; V.q.length = 0 }
  if (!V.rec) return
  const elapsed = V.startedAt ? Date.now() - V.startedAt : 0
  V.rec = false
  V.startedAt = 0
  clearInterval(V.timer)
  V.timer = 0
  stopRecBars()
  voiceStopNodes(CALL.on)
  // 尾巴：够长就单独转一段；短到半句气声就不往模型身上递
  // 通话里这轮根本没出声的话，尾巴也不用递
  if (!discard && elapsed >= VOICE_TAIL_MS && (!CALL.on || CALL.heard)) {
    const tail = voiceCut(elapsed)
    if (tail) V.q.push(tail)
  }
  V.buf = []
  V.bufLen = 0
  if (elapsed < VOICE_MIN_MS && !discard) {
    V.discard = true
    V.q.length = 0
    setVoiceBar(null)
    // 通话里本来就没人按着，别让它去说「按住说完整一句」，下一轮接着听就行
    if (!CALL.on) toast('太短了，按住说完整一句')
    return
  }
  if (V.discard || (!V.q.length && !V.sending)) { endVoice(); return }
  V.busy = true
  V.stopping = true
  setVoiceBar('busy')
  void drainVoice()
}

function setupVoice() {
  const mic = $('btn-mic')
  if (!mic) return
  mic.hidden = true
  // 麦克风键只负责进语音态，录不录由「按住说话」那一格决定
  mic.addEventListener('click', enterVoiceMode)
  $('btn-kb')?.addEventListener('click', exitVoiceMode)
  const talk = $('hold-talk')
  if (talk) {
    // 按下就录、松手就收；按下期间把指针抓住，手指划出这一格也仍然是"松手"
    talk.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      VOICEFORM.pid = Number.isFinite(e.pointerId) ? e.pointerId : null
      VOICEFORM.startY = Number.isFinite(e.clientY) && e.clientY > 0 ? e.clientY : 0
      try { talk.setPointerCapture(e.pointerId) } catch { /* 老 WebView 没有就先这样 */ }
      holdStart()
    })
    // 上滑取消：划够距离面板变红、文案改成「松开取消」，退回来就恢复
    // 两个坑（真机上就是它把面板一按就按成红的）：
    //   ① 安卓 WebView 有时回 clientY=0 的 pointermove —— 拿 0 算距离会扯出几百像素，直接判成取消；
    //   ② 多指或事件的 pointerId 换了，坐标根本不属于这一根手指。所以认 id、认有效坐标。
    talk.addEventListener('pointermove', (e) => {
      if (!VOICEFORM.holding || !V.rec) return
      if (VOICEFORM.pid !== null && e.pointerId !== VOICEFORM.pid) return
      const y = e.clientY
      if (!Number.isFinite(y) || y <= 0) return
      if (!VOICEFORM.startY) { VOICEFORM.startY = y; return }
      // 刚按下的 120ms 里手抖不算划（真按压时指尖会带一点位移）
      if (Date.now() - (V.startedAt || V.clickAt) < 120) return
      const dy = VOICEFORM.startY - y
      if (dy > VOICE_CANCEL_ON) setCancelArm(true)
      else if (dy < VOICE_CANCEL_OFF) setCancelArm(false)
    })
    talk.addEventListener('pointerup', holdEnd)
    talk.addEventListener('pointercancel', holdEnd)
  }
  syncVoice()
  // 从系统设置页回来：说一声就好，等用户自己再点麦克风（不自动录）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !micBackFromSettings) return
    micBackFromSettings = false
    if (micState() === 'granted') toast('麦克风已打开')
  })
  // 电平条一次建好，录音时只改高度（免得每帧都在造节点）
  buildRecBars()
}

/* ══════════════════════════════ 附件 */

/* 附件不跟着消息体一起传：先落地到个人云空间的「对话附件/」，
   消息里只带 fileId。这样一条消息多大都与附件无关，桌面端也能直接预览同一份文件。 */
const ATTACH_MAX_BYTES = 20 * 1024 * 1024
const ATTACH_IMAGE_MAX_SIDE = 1600
const CHAT_ATTACH_DIR = '对话附件/'
const previewUrls = new Map() // workspaceFileId → objectURL（同一条历史只取一次）

function attachId() {
  return `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function attachStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 路径里出现 \ / : * ? " < > | 会把服务端的安全落盘打回，先在客户端换掉 */
function safeName(name) {
  return String(name || 'file')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80) || 'file'
}

function extOf(name) {
  const m = /\.([a-z0-9]{1,6})$/i.exec(String(name || ''))
  return m ? m[1].toUpperCase() : 'FILE'
}

/** 落盘时为防重名加了 20261211-204805-abcd- 前缀，展示时还原成用户看到的名字 */
function prettyName(name) {
  return String(name || '').replace(/^\d{8}-\d{6}-[a-z0-9]{2,6}-/i, '')
}

function humanSize(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
  if (v >= 1024) return `${Math.round(v / 1024)} KB`
  return `${v} B`
}

function isImageAttach(a) {
  const mime = String(a?.workspaceMime || a?.type || a?.mime || '')
  if (/^image\//i.test(mime)) return true
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(a?.workspaceName || a?.name || ''))
}

/** §295 通话里抓的那一帧不是"附件"，是那一轮的临时画面：历史里也不再画出来。
    旧版本已经把它当附件写进库的（名字就叫「通话画面.jpg」），这里按名字兜住 */
function isCallFrameAttach(a) {
  if (!a || typeof a !== 'object') return false
  if (a.ephemeral === true) return true
  return String(a.name || a.workspaceName || '') === '通话画面.jpg'
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(blob)
  })
}

/** 手机相机原图动辄 8–20 MB，先缩到 1600px 再传，模型那边也够用 */
function compressImage(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = async () => {
      try {
        const scale = Math.min(1, ATTACH_IMAGE_MAX_SIDE / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        canvas.getContext('2d').drawImage(img, 0, 0, w, h)
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.86))
        URL.revokeObjectURL(url)
        if (!blob) return resolve(null)
        resolve({ blob, name: String(file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg', type: 'image/jpeg' })
      } catch {
        URL.revokeObjectURL(url)
        resolve(null)
      }
    }
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null) }
    img.src = url
  })
}

/* ══════════════════════════════ §211 附件离线

   断网时选的图和文件不该白选：原文件先落本机（IndexedDB 的 blob 区），条里标「待上传」，
   这段时间照样能连文字一起发出去 —— 消息进写队列，真正上屏前再把附件补传上去。
   upl:<localId> 记着"这一份传成的服务端 id"，补发重试不会重传第二遍。 */

function attachLocalId() {
  return 'att_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function attachBlobPut(localId, blob) {
  if (!localId || !blob) return Promise.resolve()
  return mirrorDo('blob', 'readwrite', (s) => s.put(blob, localId))
}

function attachBlobGet(localId) {
  if (!localId) return Promise.resolve(null)
  return mirrorDo('blob', 'readonly', (s) => s.get(localId))
}

function attachBlobDel(localId) {
  if (!localId) return Promise.resolve()
  return mirrorDo('blob', 'readwrite', (s) => s.delete(localId))
}

function attachUploadedGet(localId) {
  if (!localId) return Promise.resolve(null)
  return mirrorDo('kv', 'readonly', (s) => s.get('upl:' + localId))
}

function attachUploadedPut(localId, val) {
  if (!localId || !val?.id) return Promise.resolve()
  return mirrorDo('kv', 'readwrite', (s) => s.put({ id: val.id, relPath: val.relPath || '', at: Date.now() }, 'upl:' + localId))
}

/** 存进本地的一条附件摘要：不带 File、不带 blob URL（存进去也用不了） */
function attachSlim(a) {
  return {
    name: a?.name || '',
    size: Number(a?.size) || 0,
    type: a?.type || '',
    isImage: a?.isImage === true,
    workspaceFileId: a?.workspaceFileId || '',
    relPath: a?.relPath || '',
    localId: a?.localId || '',
    fingerprint: a?.fingerprint || '',
  }
}

/** 这条附件在本机的原始文件：内存里那份优先，其次回库里取 */
async function attachBlobOf(a) {
  if (!a) return null
  if (a.blob) return a.blob
  return await attachBlobGet(a.localId)
}

/** 发之前把还没上服务端的附件补传上去：真没网就抛网络错误，交给上一层整条进队列 */
async function ensureAttachmentsUploaded(list) {
  for (const a of Array.isArray(list) ? list : []) {
    // §295 通话画面这类临时帧本身就带 dataUrl 随请求走：没有原件要传，也不该进云空间
    if (!a || a.workspaceFileId || a.ephemeral || a.dataUrl) continue
    const cached = await attachUploadedGet(a.localId)
    if (cached?.id) {
      a.workspaceFileId = cached.id
      a.relPath = a.relPath || cached.relPath || ""
      a.workspaceRelPath = a.relPath
      continue
    }
    let blob = await attachBlobOf(a)
    if (!blob) throw Object.assign(new Error('附件已不在这台手机上，重选一次'), { status: 409 })
    let name = a.name || 'file'
    let type = a.type || 'application/octet-stream'
    if (a.isImage || /^image\//i.test(type)) {
      const out = await compressImage(new File([blob], name, { type }))
      if (out) { blob = out.blob; name = out.name; type = out.type }
    }
    const relPath = CHAT_ATTACH_DIR + attachStamp() + '-' + Math.random().toString(36).slice(2, 6) + '-' + safeName(name)
    const stub = { id: a.localId || a.id || '', chunked: false, progress: 0 }
    let saved = null
    try {
      saved = blob.size >= UPLOAD_CHUNK_THRESHOLD
        ? await uploadChunked(stub, blob, relPath, type, a.localId || name)
        : await uploadSmall(stub, blob, relPath, type)
    } catch (err) {
      throw asNetError(err)
    }
    if (!saved?.id) throw Object.assign(new Error('附件没传完'), { status: 0 })
    a.workspaceFileId = saved.id
    a.relPath = saved.relPath || relPath
    a.workspaceRelPath = a.relPath
    a.size = Number(saved.size) || blob.size
    await attachUploadedPut(a.localId, { id: saved.id, relPath: a.relPath })
  }
}

/** 一有网就把条里挂着的「待上传」自己传上去 */
let attachFlushing = false
async function attachFlushOffline() {
  if (attachFlushing || !getToken()) return
  const list = (S.attachments || []).filter((a) => a && a.offline && !a.workspaceFileId)
  if (!list.length) return
  attachFlushing = true
  try {
    for (const item of list) {
      if (!S.attachments.includes(item)) continue
      let blob = null
      try { blob = await attachBlobOf(item) } catch { blob = null }
      if (!blob) continue
      item.offline = false
      item.uploading = true
      item.progress = 0
      renderPending()
      await uploadOne(item, new File([blob], item.name || 'file', { type: item.type || '' }))
    }
  } finally {
    attachFlushing = false
  }
}

/** 这条已经上屏了：本机那份原件与上传映射一起清掉 */
async function attachRelease(list) {
  for (const a of Array.isArray(list) ? list : []) {
    if (!a?.localId) continue
    await attachBlobDel(a.localId)
    await mirrorDo('kv', 'readwrite', (s) => s.delete('upl:' + a.localId))
  }
}


/* ══════════════════════════════ §212 待发附件跨重启

   附件条原来只在内存里：断网选好图、还没发，App 被杀一次就没了，原件还占着库。
   这里把条里每格存成摘要（key `strip:<me>`），冷启动按 localId 从 blob 区把图取回来；
   顺手把没人引用的 blob 清掉——兜住"选了没发就退出""消息被撤回"这些留下的垃圾。 */

// 条里的东西属于"哪个会话"：切会话先存回原会话，再载入新会话那份。
// 载入完成前不放行落盘（attachStripOn），否则开机那次空重绘会把摘要冲掉。
let attachStripOn = false
let attachStripSid = null

function attachStripKey(sid) {
  const me = mirrorMe()
  return me ? 'strip:' + me + ':' + (sid || 'new') : ''
}

function attachStripSave() {
  if (!attachStripOn) return
  const key = attachStripKey(attachStripSid)
  if (!key) return
  const rows = (S.attachments || []).map((a) => ({ ...attachSlim(a), offline: a.offline === true, progress: 0 }))
  void mirrorDo('kv', 'readwrite', (s) => (rows.length ? s.put(rows, key) : s.delete(key)))
}

/** 载入某个会话没发出去的那几格：图从 blob 区重放，已有服务端 id 的算传完了 */
async function attachStripLoad(sid) {
  const key = attachStripKey(sid)
  if (!key) return
  attachStripOn = false
  attachStripSid = sid || null
  const rows = await mirrorDo('kv', 'readonly', (s) => s.get(key))
  attachStripOn = true
  if (Array.isArray(rows) && rows.length && !(S.attachments || []).length) {
    const list = []
    for (const r of rows) {
      if (!r || !r.localId) continue
      let previewUrl = ''
      if (r.isImage) {
        const blob = await attachBlobGet(r.localId)
        if (blob) previewUrl = URL.createObjectURL(blob)
      }
      list.push({
        id: r.localId,
        localId: r.localId,
        fingerprint: r.fingerprint || '',
        name: r.name || "文件",
        size: Number(r.size) || 0,
        type: r.type || "application/octet-stream",
        isImage: r.isImage === true,
        previewUrl,
        uploading: false,
        offline: !r.workspaceFileId,
        workspaceFileId: r.workspaceFileId || '',
        relPath: r.relPath || '',
        progress: 0,
        phase: '',
        abort: null,
      })
    }
    if (list.length) {
      S.attachments = list
      renderPending()
      syncSend()
      // 这次打开就是联网的：挂着的「待上传」自己传上去
      if (navigator.onLine !== false) void attachFlushOffline()
    }
  }
}

/** 没人引用的原件删掉：条里没了、待发消息里也没有，就只剩占地方 */
async function attachGc() {
  const me = mirrorMe()
  if (!me) return 0
  const keep = new Set()
  const keys = (await mirrorDo('kv', 'readonly', (s) => s.getAllKeys())) || []
  for (const k of keys) {
    const name = String(k)
    if (name.startsWith('strip:' + me + ':')) {
      const rows = await mirrorDo('kv', 'readonly', (s) => s.get(k))
      for (const r of Array.isArray(rows) ? rows : []) if (r && r.localId) keep.add(String(r.localId))
      continue
    }
    if (!name.startsWith('pending:' + me + ':')) continue
    const rows = await mirrorDo('kv', 'readonly', (s) => s.get(k))
    for (const row of Array.isArray(rows) ? rows : []) {
      const lists = [row?.meta?.attachments, row?.payload?.attachments]
      for (const list of lists) {
        for (const a of Array.isArray(list) ? list : []) if (a && a.localId) keep.add(String(a.localId))
      }
    }
  }
  const blobs = (await mirrorDo('blob', 'readonly', (s) => s.getAllKeys())) || []
  let dropped = 0
  for (const id of blobs) {
    // §217 预览缓存自己按 wf:order 淘汰，不算孤儿
    if (String(id).startsWith('wf:')) continue
    if (keep.has(String(id))) continue
    await attachBlobDel(String(id))
    dropped += 1
  }
  return dropped
}

/** 待发送区：缩略图条 + 进度 + 移除（§270 起末尾多一枚「＋」，形状与豆包一致） */
const ICON_ADD_TILE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.4v13.2M5.4 12h13.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
const ICON_THUMB_X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.6 7.6l8.8 8.8M16.4 7.6l-8.8 8.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
const ICON_CUE_ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.8 12h13.4M13 6.8l5.2 5.2-5.2 5.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>'

/* 附件挂在消息里就能直接问的两句：图片走视觉、文档走解析正文（服务端确实支持这两条路） */
const CUE_IMAGE = ['这是什么', '识别图片文字']
const CUE_FILE = ['总结要点']

function renderPending() {
  const box = $('attach-strip')
  if (!box) return
  const list = S.attachments || []
  box.innerHTML = ''
  box.hidden = list.length === 0
  $('field').classList.toggle('has-attach', list.length > 0)

  for (const item of list) {
    const cell = document.createElement('div')
    cell.className = 'thumb' + (item.uploading ? ' is-uploading' : '')
    cell.dataset.aid = item.id

    let cover = null
    if (item.isImage) {
      cover = document.createElement('img')
      cover.alt = item.name
      cover.src = item.previewUrl
    } else {
      cover = document.createElement('div')
      cover.className = 'thumb-doc'
      cover.textContent = extOf(item.name)
    }
    cell.append(cover)

    if (item.offline) {
      const wait = document.createElement('span')
      wait.className = 'thumb-pct'
      wait.textContent = '待上传'
      cell.append(wait)
    }

    if (item.uploading) {
      const pct = document.createElement('span')
      pct.className = 'thumb-pct'
      pct.textContent = attachPercentText(item)
      cell.append(pct)
      const bar = document.createElement('span')
      bar.className = 'thumb-bar'
      const fill = document.createElement('i')
      fill.style.width = `${Math.round((item.progress || 0) * 100)}%`
      bar.append(fill)
      cell.append(bar)
    }

    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'thumb-x'
    x.innerHTML = ICON_THUMB_X
    x.setAttribute('aria-label', `移除 ${item.name}`)
    x.addEventListener('click', () => {
      // 用户自己撤的：这次上传作废，服务端分片也一起清掉，别留下一个永远续不上的记录
      item.cancelled = true
      if (item.abort) item.abort()
      dropUploadSession(item)
      if (item.localId) void attachRelease([item])
      S.attachments = S.attachments.filter((a) => a.id !== item.id)
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      renderPending()
      syncSend()
    })
    cell.append(x)
    box.append(cell)
  }

  // 条尾那枚「＋」：同一处入口再加一个，不用回到输入行左边找
  if (list.length) {
    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'thumb-add'
    add.innerHTML = ICON_ADD_TILE
    add.setAttribute('aria-label', '再加一个附件')
    add.addEventListener('click', openAttachSheet)
    box.append(add)
  }

  renderCues()
  syncCard()
  attachStripSave()
}

/** 附件就绪后的一排「一句话就发」：点了直接发，图片和文档各给对应的问法 */
function renderCues() {
  const row = $('cue-row')
  if (!row) return
  const list = S.attachments || []
  const hasImage = list.some((a) => a.isImage)
  const hasFile = list.some((a) => !a.isImage)
  const labels = [...(hasImage ? CUE_IMAGE : []), ...(hasFile ? CUE_FILE : [])]
  row.innerHTML = ''
  row.hidden = labels.length === 0
  for (const label of labels) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'cue-chip'
    chip.dataset.cue = label
    chip.innerHTML = `<span>${label}</span>${ICON_CUE_ARROW}`
    chip.addEventListener('click', () => {
      // 还在上传就先落成草稿，等传完再发（sendNow 自己有这道闸）
      composerWrite(label)
      sendNow()
    })
    row.append(chip)
  }
}

/** 卡里有几节：附件行 / chips 行有内容时，输入行上面才画那条分隔线 */
function syncCard() {
  const card = $('composer-card')
  if (!card) return
  const strip = $('attach-strip')?.hidden === false
  const cues = $('cue-row')?.hidden === false
  card.classList.toggle('is-stacked', Boolean(strip || cues))
}

function attachPercentText(item) {
  if (item.phase === 'prepare') return '压缩中'
  if (item.phase === 'save') return '保存中'
  const percent = Math.round((item.progress || 0) * 100)
  return `${percent < 1 ? 1 : percent}%`
}

/** 只改这一格，避免整条重绘把缩略图闪一下 */
function setAttachProgress(item, ratio, phase) {
  if (phase) item.phase = phase
  if (typeof ratio === 'number') item.progress = Math.max(0, Math.min(0.98, ratio))
  const cell = document.querySelector(`#attach-strip .thumb[data-aid="${item.id}"]`)
  if (!cell) return
  const pct = cell.querySelector('.thumb-pct')
  const fill = cell.querySelector('.thumb-bar i')
  const text = attachPercentText(item)
  if (pct && pct.textContent !== text) pct.textContent = text
  if (fill) fill.style.width = `${Math.round((item.progress || 0) * 100)}%`
  if (!pct) renderPending()
}

/* ─────────────── 上传：XHR + 分片 ───────────────
   手机相册原图和录音十几 MB，一次性 base64 塞 JSON 有两个毛病：看不到进度、
   断一次就得从头再来。这里改成：
     < 1.5MB  一次 POST（省两次往返），XHR 的 upload.onprogress 出百分比；
     ≥ 1.5MB  init → 逐片 PUT → complete，断了只补没到的那几片。 */
const UPLOAD_CHUNK_THRESHOLD = 1.5 * 1024 * 1024
const UPLOAD_RETRIES = 3

/* 跨进程续传：手机上杀后台是常态，进程没了内存里的 uploadId 也没了。
   把「这份文件 → 服务端那次上传」记到 localStorage，下次再选同一个文件时先问
   服务端还差哪几片，能接着传就接着传。

   指纹用 name + size + lastModified：同一个文件重新选（哪怕换了进程）这三项不变；
   同名文件被改过内容，size 或 mtime 会变，指纹自然不同。重命名过就当新文件重传，
   这比认错文件安全。 */
const RESUME_KEY = 'eab.upload.resume'
const RESUME_TTL = 24 * 60 * 60 * 1000 // 和服务端分片的清扫周期对齐

function fingerprintOf(file) {
  return `${file.name || ''}|${file.size || 0}|${file.lastModified || 0}`
}

function readResumeMap() {
  try {
    const raw = localStorage.getItem(RESUME_KEY)
    const map = raw ? JSON.parse(raw) : {}
    return map && typeof map === 'object' ? map : {}
  } catch {
    return {}
  }
}

function writeResumeMap(map) {
  try {
    const now = Date.now()
    for (const key of Object.keys(map)) {
      if (!map[key] || now - (map[key].at || 0) > RESUME_TTL) delete map[key]
    }
    localStorage.setItem(RESUME_KEY, JSON.stringify(map))
  } catch {
    // 存储满了就放弃续传，不影响本次上传
  }
}

function resumeGet(fp) {
  if (!fp) return null
  const entry = readResumeMap()[fp]
  if (!entry || !entry.uploadId) return null
  if (Date.now() - (entry.at || 0) > RESUME_TTL) return null
  return entry
}

function resumePut(fp, entry) {
  if (!fp) return
  const map = readResumeMap()
  map[fp] = { ...entry, at: Date.now() }
  writeResumeMap(map)
}

function resumeDel(fp) {
  if (!fp) return
  const map = readResumeMap()
  if (!map[fp]) return
  delete map[fp]
  writeResumeMap(map)
}

function xhrSend(method, path, opts = {}) {
  const { body, contentType, timeout, onProgress } = opts
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    xhr.open(method, withAs(path), true)
    const headers = authHeaders(contentType ? { 'content-type': contentType } : {})
    for (const name of Object.keys(headers)) xhr.setRequestHeader(name, headers[name])
    xhr.timeout = timeout || 60000
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) onProgress(event.loaded, event.total)
      }
    }
    xhr.onload = () => {
      let payload = null
      try { payload = xhr.responseText ? JSON.parse(xhr.responseText) : null } catch { /* 非 JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && payload && payload.ok === true) {
        return finish(resolve, payload.data)
      }
      const err = new Error((payload && (payload.message || payload.msg)) || `上传失败（${xhr.status}）`)
      err.status = xhr.status
      err.code = (payload && payload.code) || ''
      finish(reject, err)
    }
    xhr.onerror = () => finish(reject, new Error('网络中断'))
    xhr.ontimeout = () => finish(reject, new Error('上传超时'))
    xhr.onabort = () => {
      const err = new Error('已取消上传')
      err.cancelled = true
      finish(reject, err)
    }
    opts.onAbort && opts.onAbort(() => xhr.abort())
    xhr.send(body === undefined ? null : body)
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 分片/单片都可能被弱网掐断：可重试的错就退避重来，鉴权和超限直接抛 */
async function withRetry(fn) {
  let lastError = null
  for (let attempt = 0; attempt < UPLOAD_RETRIES; attempt += 1) {
    try {
      return await fn(attempt)
    } catch (err) {
      lastError = err
      // 用户自己取消的不要重试：重试等于把已经放弃的上传又续上
      if (err?.cancelled) throw err
      if (err.status === 401 || err.status === 403 || err.status === 413) throw err
      if (attempt < UPLOAD_RETRIES - 1) await sleep(500 * (attempt + 1) * (attempt + 1))
    }
  }
  throw lastError
}

async function uploadSmall(item, blob, relPath, type) {
  const dataUrl = await blobToDataUrl(blob)
  setAttachProgress(item, 0, 'upload')
  return xhrSend('POST', '/api/workspace/files', {
    contentType: 'application/json',
    timeout: 120000,
    body: JSON.stringify({ path: relPath, contentBase64: String(dataUrl).split(',')[1] || '', mime: type }),
    onProgress: (loaded, total) => setAttachProgress(item, total ? loaded / total : 0),
    onAbort: (abort) => { item.abort = abort },
  })
}

async function uploadChunked(item, blob, relPath, type, fp) {
  item.chunked = true
  let uploadId = ''
  let chunkSize = 2 * 1024 * 1024
  let totalChunks = 1
  let have = new Set()
  let resumed = false

  // 1) 先看上次有没有没传完的
  const cached = resumeGet(fp)
  if (cached) {
    try {
      const st = await api(`/api/mobile/upload/status?uploadId=${encodeURIComponent(cached.uploadId)}`, { cache: 'no-store' })
      const received = Array.isArray(st?.received) ? st.received.map((n) => Number(n)) : []
      if (st && st.uploadId && Number(st.size) === blob.size && Number(st.totalChunks) > 0) {
        uploadId = String(st.uploadId)
        chunkSize = Number(st.chunkSize) || chunkSize
        totalChunks = Number(st.totalChunks) || totalChunks
        have = new Set(received)
        relPath = String(st.relPath || cached.relPath || relPath)
        resumed = have.size > 0
        if (resumed) {
          const percent = Math.min(98, Math.round((have.size / totalChunks) * 100))
          toast(`接着上次继续传：已传 ${percent}%`)
        }
      } else {
        resumeDel(fp)
      }
    } catch {
      // 服务端那份已经过期被清掉了：当作新上传
      resumeDel(fp)
    }
  }

  // 2) 没有可续的就开一次新的
  if (!uploadId) {
    const init = await api('/api/mobile/upload/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: relPath, size: blob.size, mime: type }),
    })
    uploadId = String(init?.uploadId || '')
    if (!uploadId) throw new Error('上传初始化失败')
    chunkSize = Number(init.chunkSize) || chunkSize
    totalChunks = Number(init.totalChunks) || totalChunks
    have = new Set((init.received || []).map((n) => Number(n)))
    resumePut(fp, { uploadId, relPath, size: blob.size, mime: type, chunkSize, totalChunks })
  }

  const totalBytes = blob.size || 1
  let doneBytes = 0
  for (const index of have) doneBytes += Math.max(0, Math.min(chunkSize, totalBytes - index * chunkSize))
  setAttachProgress(item, doneBytes / totalBytes, 'upload')

  for (let index = 0; index < totalChunks; index += 1) {
    if (have.has(index)) continue
    const start = index * chunkSize
    const end = Math.min(totalBytes, start + chunkSize)
    const slice = blob.slice(start, end)
    const base = doneBytes
    await withRetry(() => xhrSend(
      'PUT',
      `/api/mobile/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`,
      {
        body: slice,
        contentType: 'application/octet-stream',
        timeout: 120000,
        onProgress: (loaded) => setAttachProgress(item, (base + loaded) / totalBytes),
        onAbort: (abort) => { item.abort = abort },
      },
    ))
    doneBytes = base + slice.size
    setAttachProgress(item, doneBytes / totalBytes)
    // 每传完一片就记一次：进程随时可能被系统杀掉
    resumePut(fp, { uploadId, relPath, size: blob.size, mime: type, chunkSize, totalChunks, received: have.size + 1 })
  }

  setAttachProgress(item, 0.99, 'save')
  const saved = await api('/api/mobile/upload/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uploadId }),
  })
  if (saved && saved.ok === false) {
    const lost = Array.isArray(saved.missing) && saved.missing.length ? `（缺 ${saved.missing.length} 片）` : ''
    throw new Error(`${saved.message || '文件没有完整送达'}${lost}`)
  }
  resumeDel(fp)
  return saved
}

async function uploadOne(item, file) {
  item.fingerprint = item.fingerprint || fingerprintOf(file)
  attachStripSave()
  try {
    let blob = file
    let name = file.name || item.name || 'file'
    let type = file.type || 'application/octet-stream'
    if (item.isImage) {
      setAttachProgress(item, 0, 'prepare')
      const out = await compressImage(file)
      if (out) { blob = out.blob; name = out.name; type = out.type }
    }
    const relPath = `${CHAT_ATTACH_DIR}${attachStamp()}-${Math.random().toString(36).slice(2, 6)}-${safeName(name)}`
    const saved = blob.size >= UPLOAD_CHUNK_THRESHOLD
      ? await uploadChunked(item, blob, relPath, type, item.fingerprint)
      : await uploadSmall(item, blob, relPath, type)
    item.name = name
    item.type = type
    item.size = Number(saved?.size) || blob.size
    item.workspaceFileId = saved?.id || ''
    item.relPath = saved?.relPath || relPath
    item.uploading = false
    item.progress = 1
    item.phase = ''
    item.abort = null
    item.offline = false
    if (item.localId) void attachUploadedPut(item.localId, { id: item.workspaceFileId, relPath: item.relPath })
    renderPending()
    syncSend()
    attachStripSave()
  } catch (err) {
    // 传不上去就别留在条里：发出去一半的附件比没有更难解释
    const cancelled = item.cancelled || /已取消/.test(err?.message || '')
    if (cancelled) dropUploadSession(item)
    // 只是没网：附件留在条里标「待上传」，联网自己补传，别让人重选一遍
    if (!cancelled && isNetError(asNetError(err)) && item.localId) {
      item.uploading = false
      item.offline = true
      item.progress = 0
      item.phase = ''
      item.abort = null
      renderPending()
      syncSend()
      toast(item.name + ' 先留在本机，联网后自动传')
      return
    }
    const uploaded = Math.round(Math.min(0.98, item.progress || 0) * 100)
    const keep = !cancelled && item.chunked === true && uploaded >= 5
    S.attachments = S.attachments.filter((a) => a.id !== item.id)
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
    renderPending()
    syncSend()
    const tail = keep ? `，下次选同一个文件可从 ${uploaded}% 接着传` : ''
    if (!cancelled) toast(`${item.name} 没传上去：${err.message || '网络异常'}${tail}`)
  }
}

/** 中止并清掉这次上传在服务端的残留分片（尽力而为，失败也不拦着 UI） */
function dropUploadSession(item) {
  const fp = item?.fingerprint
  const entry = fp ? resumeGet(fp) : null
  resumeDel(fp)
  if (!entry?.uploadId) return
  void fetch(withAs('/api/mobile/upload/abort'), {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ uploadId: entry.uploadId }),
    keepalive: true,
  }).catch(() => {})
}

function addLocalFiles(files) {
  for (const file of Array.from(files || [])) {
    if (!file) continue
    if (file.size > ATTACH_MAX_BYTES) {
      toast(`${file.name} 超过 ${humanSize(ATTACH_MAX_BYTES)}，换一张/换一个文件`)
      continue
    }
    const isImage = /^image\//i.test(file.type)
    const item = {
      id: attachId(),
      name: file.name || (isImage ? '图片' : '文件'),
      size: file.size,
      type: file.type || 'application/octet-stream',
      isImage,
      previewUrl: isImage ? URL.createObjectURL(file) : '',
      uploading: true,
      progress: 0,
      phase: '',
      abort: null,
      workspaceFileId: '',
      // §211：原件在本机留一份，断网也能连文字一起发
      localId: attachLocalId(),
      blob: file,
      offline: false,
    }
    attachStripSid = (S.attachments || []).length ? attachStripSid : S.sessionId || null
    attachStripOn = true
    S.attachments.push(item)
    void attachBlobPut(item.localId, file)
    // 已经没网了就别让进度条空转：直接标「待上传」，等联网自己传
    if (navigator.onLine === false) {
      item.uploading = false
      item.offline = true
    }
    renderPending()
    syncSend()
    if (!item.offline) void uploadOne(item, file)
  }
}

function clearAttachments() {
  // 换会话：这一格一格先存回它所属的会话，原件留着，等回来接着发
  if ((S.attachments || []).length) attachStripSave()
  for (const item of S.attachments) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  }
  S.attachments = []
  attachStripOn = false
  renderPending()
}

function openAttachSheet() {
  openSheet([
    { label: '拍照', onClick: () => $('pick-camera').click() },
    { label: '从相册选择', onClick: () => $('pick-gallery').click() },
    { label: '选择文件', onClick: () => $('pick-file').click() },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

/** §217 看过的图留在本机：下一屏、断网、地铁里都不用再要一次 */
const PREVIEW_CACHE_MAX = 512 * 1024   // 单张上限，超过就别占地方
const PREVIEW_KEEP = 120               // 最多留这么多张，按看过的时间淘汰
const previewKey = (id) => 'wf:' + id

/**
 * 大图先压小再存。
 *
 * §217 的上限是"整张超过 512KB 就不存"——手机相册里随手一张就是 2~4MB，等于最常见的图
 * 从来没有进过缓存，断网时还是空一格。缓存要的是"看得见"，不是"原样"：缩到 1280 长边、
 * JPEG 分三档质量试，能压进上限就存，压不下来才放弃（缓存是加成，不该拖慢看图和上传）。
 */
const PREVIEW_CACHE_SIDE = 1280

async function previewShrink(blob) {
  try {
    const bmp = await createImageBitmap(blob)
    let side = PREVIEW_CACHE_SIDE
    for (let round = 0; round < 3; round += 1) {
      const scale = Math.min(1, side / Math.max(bmp.width, bmp.height, 1))
      const w = Math.max(1, Math.round(bmp.width * scale))
      const h = Math.max(1, Math.round(bmp.height * scale))
      const cv = document.createElement('canvas')
      cv.width = w
      cv.height = h
      const ctx = cv.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(bmp, 0, 0, w, h)
      for (const q of [0.82, 0.66, 0.5]) {
        const out = await new Promise((r) => cv.toBlob(r, 'image/jpeg', q))
        if (out && out.size && out.size <= PREVIEW_CACHE_MAX) return out
      }
      side = Math.round(side * 0.72)
    }
    return null
  } catch { return null }
}

async function previewCachePut(fileId, blob) {
  const me = mirrorMe()
  if (!me || !(blob instanceof Blob) || !blob.size) return
  if (blob.size > PREVIEW_CACHE_MAX) {
    const small = await previewShrink(blob)
    if (!small) return
    blob = small
  }
  await mirrorDo('blob', 'readwrite', (s) => s.put(blob, previewKey(fileId)))
  const orderKey = 'wf:order:' + me
  const saved = await mirrorDo('kv', 'readonly', (s) => s.get(orderKey))
  const list = (Array.isArray(saved) ? saved : []).filter((x) => x !== fileId)
  list.push(fileId)
  while (list.length > PREVIEW_KEEP) {
    await mirrorDo('blob', 'readwrite', (s) => s.delete(previewKey(list.shift())))
  }
  await mirrorDo('kv', 'readwrite', (s) => s.put(list, orderKey))
}

/** 历史消息里的图片要带 Bearer 取，<img src> 发不了自定义头，只能先取成 blob */
async function previewUrlOf(fileId) {
  const key = String(fileId)
  if (previewUrls.has(key)) return previewUrls.get(key)
  const hit = await mirrorDo('blob', 'readonly', (s) => s.get(previewKey(key)))
  if (hit instanceof Blob) {
    const url = URL.createObjectURL(hit)
    previewUrls.set(key, url)
    return url
  }
  const res = await fetch(withAs(`/api/workspace/files/${encodeURIComponent(key)}/preview`), {
    headers: authHeaders(),
    cache: 'no-store',
  })
  if (!res.ok) {
    // 服务端明确说没有，和"根本连不上"是两件事：一个没救了，一个等会儿还能看
    throw Object.assign(new Error(`预览取不到（${res.status}）`), {
      code: res.status === 404 || res.status === 410 ? 'GONE' : 'UNAVAILABLE',
    })
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  previewUrls.set(key, url)
  void previewCachePut(key, blob)
  return url
}

/* ══════════════════════════════ §236 看图：捏合、点放大、放大后拖着看

   以前整张图塞进一屏：1440 宽的截图压到 358，字就是一片灰点。
   这里给查看器装一套手势，三个入口（对话图片、云空间产物、任务产物）共用一个查看器。 */
const ZOOM_MAX = 4
const ZOOM_POINT = 2.5
const ZOOM_TAP_MS = 320
const ZOOM_SLOP = 8
let ZV = null
let CV = null

function zoomMake(el, box) {
  const st = {
    el, box,
    s: 1, x: 0, y: 0,
    bw: 0, bh: 0, vw: 0, vh: 0,
    mode: '', d0: 1, s0: 1, x0: 0, y0: 0,
    ax: 0, ay: 0, t0: 0, moved: false, onImage: false,
  }

  const paint = (anim) => {
    el.classList.toggle('is-zoom-anim', !!anim)
    el.style.transform = `translate3d(${st.x}px, ${st.y}px, 0) scale(${st.s})`
    box.classList.toggle('is-zoomed', st.s > 1.02)
  }

  // 尺寸只在没变形时量，量一次记住；换图后由 reset() 作废
  const base = () => {
    if (st.bw > 0 && st.bh > 0) return
    const prev = el.style.transform
    el.style.transform = 'none'
    const r = el.getBoundingClientRect()
    st.bw = Math.max(1, r.width)
    st.bh = Math.max(1, r.height)
    el.style.transform = prev
    const rb = box.getBoundingClientRect()
    st.vw = rb.width
    st.vh = rb.height
  }

  // 拖到边就停：小图不许拖出黑边，大图不许拖出画面
  const clamp = () => {
    base()
    const mx = Math.max(0, (st.bw * st.s - st.vw) / 2)
    const my = Math.max(0, (st.bh * st.s - st.vh) / 2)
    st.x = Math.min(mx, Math.max(-mx, st.x))
    st.y = Math.min(my, Math.max(-my, st.y))
  }

  // 以 (cx, cy) 为不动点缩放：手指下面那一点不会跑
  const toPoint = (s2, cx, cy) => {
    base()
    const b = box.getBoundingClientRect()
    const ox = cx - (b.left + b.width / 2)
    const oy = cy - (b.top + b.height / 2)
    const k = s2 / st.s
    st.x = ox - (ox - st.x) * k
    st.y = oy - (oy - st.y) * k
    st.s = s2
    if (st.s <= 1.02) { st.s = 1; st.x = 0; st.y = 0 }
    clamp()
  }

  const reset = () => {
    st.s = 1; st.x = 0; st.y = 0; st.bw = 0; st.bh = 0; st.vw = 0; st.vh = 0; st.mode = ''
    paint(false)
  }

  const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)
  const middle = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 })

  box.addEventListener('touchstart', (e) => {
    el.classList.remove('is-zoom-anim')
    const ts = Array.from(e.touches)
    st.onImage = ts.length > 0 && ts.every((t) => t.target === el || el.contains(t.target))
    if (ts.length >= 2) {
      st.mode = 'pinch'
      st.d0 = Math.max(1, spread(ts))
      st.s0 = st.s; st.x0 = st.x; st.y0 = st.y
      st.moved = true
      return
    }
    if (!ts.length) return
    st.mode = 'drag'
    st.ax = ts[0].clientX; st.ay = ts[0].clientY
    st.x0 = st.x; st.y0 = st.y
    st.t0 = Date.now(); st.moved = false
  }, { passive: false })

  box.addEventListener('touchmove', (e) => {
    const ts = Array.from(e.touches)
    if (st.mode === 'pinch' && ts.length >= 2) {
      e.preventDefault()
      const m = middle(ts)
      const s2 = Math.min(ZOOM_MAX, Math.max(1, st.s0 * spread(ts) / st.d0))
      st.s = st.s0; st.x = st.x0; st.y = st.y0
      toPoint(s2, m.x, m.y)
      paint(false)
      return
    }
    if (st.mode !== 'drag' || ts.length !== 1) return
    const dx = ts[0].clientX - st.ax
    const dy = ts[0].clientY - st.ay
    if (Math.abs(dx) + Math.abs(dy) > ZOOM_SLOP) st.moved = true
    // 图一屏装得下就不用拖；宽图（图表按 viewBox 写宽）在 1 倍就已经超出画面
    base()
    if (st.bw * st.s <= st.vw + 1 && st.bh * st.s <= st.vh + 1) return
    e.preventDefault()
    st.x = st.x0 + dx
    st.y = st.y0 + dy
    clamp()
    paint(false)
  }, { passive: false })

  box.addEventListener('touchend', (e) => {
    const ts = Array.from(e.touches)
    if (st.mode === 'pinch') {
      if (ts.length === 1) {
        st.mode = 'drag'
        st.ax = ts[0].clientX; st.ay = ts[0].clientY
        st.x0 = st.x; st.y0 = st.y
        st.t0 = Date.now(); st.moved = true
        return
      }
      st.mode = ''
      if (st.s < 1.02) { st.s = 1; st.x = 0; st.y = 0; clamp() }
      paint(true)
      return
    }
    if (st.mode !== 'drag') return
    const tap = !st.moved && Date.now() - st.t0 < ZOOM_TAP_MS && st.onImage
    st.mode = ''
    if (!tap) { if (!ts.length) paint(true); return }
    if (st.s > 1.02) { st.s = 1; st.x = 0; st.y = 0; clamp(); paint(true); return }
    toPoint(ZOOM_POINT, st.ax, st.ay)
    paint(true)
  })
  return { st, reset, paint, base }
}

function zoomAttach() {
  const el = $('img-viewer-img')
  const box = $('img-viewer')
  if (!el || !box) return null
  ZV = zoomMake(el, box)
  return ZV
}

function openImageViewer(src) {
  if (!src) return
  if (!ZV) zoomAttach()
  if (ZV) ZV.reset()
  $('img-viewer-img').src = src
  $('img-viewer').hidden = false
}

function closeImageViewer() {
  if (ZV) ZV.reset()
  $('img-viewer').hidden = true
  $('img-viewer-img').removeAttribute('src')
}

/** 图表放大：卡片里是缩排的静态图，看清数字得靠这一层。
 *  克隆整块 .answer-chart 进来，class 还在，样式跟着走。 */
function openChartViewer(card) {
  const slot = $('chart-viewer-slot')
  if (!slot || !card) return
  slot.innerHTML = ''
  const clone = card.querySelector('.answer-chart')
  if (!clone) return
  const copy = clone.cloneNode(true)
  const svg = copy.querySelector('svg')
  if (svg) {
    const box = (svg.getAttribute('viewBox') || '').trim().split(/\s+/).map(Number)
    const natural = Number.isFinite(box[2]) && box[2] > 0 ? box[2] : 640
    // 铺满可用宽、但不缩：饼图 220 太窄，宽图 640 缩到屏宽就看不清字了
    const avail = Math.max(240, (viewerBox().clientWidth || 390) - 32)
    const width = Math.max(natural, avail)
    svg.style.width = `${width}px`
    svg.style.height = 'auto'
    svg.style.maxWidth = 'none'
    // 整块宽度也按它定：饼图的图例这时才会换行，而不是把卡片撑到 500 宽
    slot.style.width = `${width + 16}px`
  }
  slot.append(copy)
  $('chart-viewer').hidden = false
  // 捏合、点一下放大、放大后拖着看 —— 和看图共用一套手势，只是这里量的是整块图表
  CV = zoomMake(slot, viewerBox())
  CV.reset()
  // 宽图从最左边开始看（和以前的横滑一致），而不是从中间裁一刀
  CV.base()
  const wide = CV.st.bw - CV.st.vw
  if (wide > 1) {
    CV.st.x = wide / 2
    CV.paint(false)
  }
}

function viewerBox() {
  return document.querySelector('.chart-viewer-scroll') || $('chart-viewer')
}

/** 宽表 / 长代码行放大：390 宽的屏上八列表每列被压到 56，长代码行只能一行行蹭。
 *  这一层按原来的自然宽度摊开（表格每列至少 96、代码按最长那行），
 *  捏合、点一下、拖着看、点黑边关 —— 和看图、看图表共用一套手势。 */
function openWideViewer(block) {
  const slot = $('chart-viewer-slot')
  if (!slot || !block) return
  const isTable = block.classList.contains('tbl')
  const inner = isTable ? block.querySelector('table') : block.querySelector('pre')
  if (!inner) return
  slot.innerHTML = ''
  const copy = block.cloneNode(true)
  delete copy.dataset.boundTap
  const avail = Math.max(240, (viewerBox().clientWidth || 390) - 32)
  // 表格的列宽下限是按容器宽度算的，所以先给一个"桌面宽"再按真实排版补一次；
  // 代码块直接量最长那行，量出来就是它需要的宽度。
  const cols = Number(block.dataset.cols) || 4
  let width = isTable ? Math.max(avail, cols * 96) : Math.max(avail, inner.scrollWidth + 24)
  slot.style.width = width + 'px'
  slot.append(copy)
  if (isTable) {
    const real = Math.ceil(copy.querySelector('table').getBoundingClientRect().width)
    if (real > width + 1) {
      width = real
      slot.style.width = real + 'px'
    }
  }
  $('chart-viewer').hidden = false
  CV = zoomMake(slot, viewerBox())
  CV.reset()
  // 从左边开始看：表格先看第一列（行标题），代码先看行首
  CV.base()
  const wide = CV.st.bw - CV.st.vw
  if (wide > 1) {
    CV.st.x = wide / 2
    CV.paint(false)
  }
}

function closeChartViewer() {
  const viewer = $('chart-viewer')
  if (!viewer || viewer.hidden) return
  if (CV) { CV.reset(); CV = null }
  viewer.hidden = true
  const slot = $('chart-viewer-slot')
  slot.innerHTML = ''
  // 宽度是按内容写进去的，不清掉会把下一次（图片/图表/表格）挤在上一块的宽度里
  slot.style.width = ''
}

/** 气泡顶上的附件块：图片可点开大图，文档是一枚带大小的小卡片 */
/** 原件已经不在这台手机上了（系统清了存储、换了机器）：留一枚能认出来的占位，别让气泡变空框 */
function attachMissNode(a, label = '原件不在了') {
  const chip = document.createElement('div')
  chip.className = 'file-chip attach-miss'
  const name = prettyName(a?.name || '') || '附件'
  chip.innerHTML = `<i>${esc(extOf(name))}</i>`
  const col = document.createElement('div')
  const title = document.createElement('b')
  title.textContent = name
  const sub = document.createElement('span')
  sub.textContent = label
  col.append(title, sub)
  chip.append(col)
  return chip
}

/** 图没画出来时该说什么：服务端说没有才是"没了"，连不上/出错都只是"等会儿再看" */
function previewMissLabel(e) {
  if (String(e?.code || '') === 'GONE') return '原件不在了'
  return '稍后再看'
}

function buildAttachBlock(list) {
  const box = document.createElement('div')
  box.className = 'msg-attach'
  const images = list.filter(isImageAttach)
  // 只有一张图时按原比例显示：截图/长图被裁成方块是最容易挨骂的地方
  if (images.length === 1) box.classList.add('single')

  for (const a of list) {
    if (isImageAttach(a)) {
      const img = document.createElement('img')
      img.alt = a.name || '图片'
      if (a.previewUrl) {
        img.src = a.previewUrl
      } else if (a.workspaceFileId) {
        img.style.opacity = '0.4'
        previewUrlOf(a.workspaceFileId).then((url) => {
          img.src = url
          img.style.opacity = ''
        }).catch((e) => { img.replaceWith(attachMissNode(a, previewMissLabel(e))) })
      } else if (a.localId) {
        img.style.opacity = '0.4'
        attachBlobGet(a.localId).then((blob) => {
          if (!blob) { img.replaceWith(attachMissNode(a)); return }
          img.src = URL.createObjectURL(blob)
          img.style.opacity = ''
        }).catch(() => { img.replaceWith(attachMissNode(a)) })
      } else if (a.dataUrl) {
        img.src = a.dataUrl
      } else {
        continue
      }
      img.addEventListener('click', () => openImageViewer(img.src))
      box.append(img)
      continue
    }

    const chip = document.createElement('div')
    chip.className = 'file-chip'
    const displayName = prettyName(a.workspaceName || a.name)
    chip.innerHTML = `<i>${esc(extOf(displayName))}</i>`
    const bodyCol = document.createElement('div')
    const title = document.createElement('b')
    title.textContent = displayName || '文件'
    const sub = document.createElement('span')
    sub.textContent = humanSize(a.size)
    bodyCol.append(title, sub)
    chip.append(bodyCol)
    box.append(chip)
    // 还没上服务端的那份要原件才传得出去：原件不在就当场标出来，别等发送才失败
    if (a.localId && !a.workspaceFileId) {
      attachBlobGet(a.localId).then((blob) => {
        if (blob) return
        chip.classList.add('attach-miss')
        sub.textContent = '原件不在了'
      }).catch(() => { /* 取不到就按正常样子留着 */ })
    }
  }
  return box
}

/* ══════════════════════════════ §205 本地优先搜索

   列表里的标题命中一直是本地过滤；这里补上"正文命中"的本地那一半：
   镜像存了哪些会话就扫哪些，毫秒级出结果，服务端那份回来再合并。
   索引是懒建的，一次搜索建一次，之后每次改消息就作废重来。 */

let localIdx = null

async function buildLocalIdx() {
  const me = mirrorMe()
  if (!me) return []
  const order = await mirrorDo('kv', 'readonly', (st) => st.get('order:' + me))
  const keys = Array.isArray(order) ? order : []
  const out = []
  for (const key of keys) {
    const rows = await mirrorDo('msg', 'readonly', (st) => st.get(key))
    if (!Array.isArray(rows)) continue
    const sid = String(key).slice(String(me).length + 1)
    const title = (S.sessions || []).find((x) => x && x.id === sid)?.title || ''
    for (const row of rows) {
      const text = String(row?.text || '')
      if (!text) continue
      out.push({
        sid,
        title,
        messageId: row.id || '',
        at: Date.parse(row.createdAt || '') || 0,
        text,
        low: text.toLowerCase(),
      })
    }
  }
  return out
}

// 片段：命中词前后各截一点，换行压成空格，两端加省略号
function hitSnippet(text, idx, len) {
  const from = Math.max(0, idx - 16)
  const to = Math.min(text.length, idx + len + 24)
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim()
  return (from > 0 ? '…' : '') + body + (to < text.length ? '…' : '')
}

function localHits(word, limit = 20) {
  const q = String(word || '').toLowerCase()
  if (!q || !localIdx) return []
  const hits = []
  for (const row of localIdx) {
    const idx = row.low.indexOf(q)
    if (idx < 0) continue
    hits.push({
      sessionId: row.sid,
      messageId: row.messageId,
      title: row.title,
      snippet: hitSnippet(row.text, idx, q.length),
      at: row.at,
      matchedIn: 'message',
    })
  }
  // 新的在前：同一条会话提过多次时，列表只留最新那条（renderSessions 自己会去重）
  hits.sort((a, b) => b.at - a.at)
  return hits.slice(0, limit)
}

async function searchLocal(word) {
  if (!localIdx) localIdx = await buildLocalIdx()
  return localHits(word)
}

/** 服务端结果 + 本地结果：按 (会话, 消息) 去重，新的在前 */
function mergeHits(a, b) {
  const seen = new Set()
  const out = []
  for (const hit of [].concat(a || [], b || [])) {
    if (!hit || !hit.sessionId) continue
    const key = hit.sessionId + '|' + (hit.messageId || hit.matchedIn || '')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(hit)
  }
  out.sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0))
  return out
}

/* ══════════════════════════════ 事件绑定 */

$('btn-new').addEventListener('click', () => openChat(null, ''))
$('btn-new-empty').addEventListener('click', () => openChat(null, ''))

/* §242：会话页自带搜索框，不再有第二枚放大镜入口 */

/* ── 多选 ── */
$('sel-cancel').addEventListener('click', exitPick)
$('sel-pin').addEventListener('click', () => void pinPicked())
$('sel-del').addEventListener('click', askDeletePicked)
/* 任务状态不再有独立入口：进行中/待审批都写在「最近」列表那条会话的副行上 */

/* ── 云空间 ── */
$('btn-space-back').addEventListener('click', () => { if (!spaceOpenUp()) go('me') })
$('btn-space-refresh').addEventListener('click', () => { void loadSpace().then(() => toast('已刷新')) })
$('btn-space-new').addEventListener('click', () => openNewSpaceFolder())

/* ── 文件预览页 ── */
$('btn-view-back').addEventListener('click', () => {
  const from = VIEW.from
  VIEW.item = null
  VIEW.from = ''
  showScreen(from === 'task' ? 'task' : 'space')
})

/* ── 项目页 ── */
$('btn-project-back').addEventListener('click', () => {
  if (S.sessionId && S.view === 'chat') go('chat')
  else if (S.sessionId) go('list')
  else go('me')
})
$('btn-proj-back').addEventListener('click', () => projBack())
$('btn-pfile-back').addEventListener('click', () => showScreen('proj'))

/* ── 已归档 ── */
$('btn-archived-back').addEventListener('click', () => go('me'))
  $('btn-schedules-back').addEventListener('click', () => go('chat'))
  nsBind()
  $('btn-plugins-back').addEventListener('click', () => go('chat'))
plugTabsBind()
connTabsBind()
plugSearchBind()
$('btn-add-any').addEventListener('click', () => {
  if (S.plugTab === 'skills') openSkillAdd()
  else if (S.plugTab !== 'connectors') openPluginAdd()
})
$('btn-plugin-back').addEventListener('click', () => { void openPlugins() })
$('plugin-toggle').addEventListener('click', () => { if (PLUGIN_VIEW.item) void pluginToggle(PLUGIN_VIEW.item, !PLUGIN_VIEW.item.enabled) })
$('btn-plugin-more').addEventListener('click', () => openPluginActions(PLUGIN_VIEW.item))
/* ── 插件页面 / 安装插件 ── */
$('btn-pa-back').addEventListener('click', () => { void openPlugins() })
$('pa-src').querySelectorAll('button[data-src]').forEach((b) => {
  b.addEventListener('click', () => setPluginAddSource(b.dataset.src))
})
$('pa-submit').addEventListener('click', () => { void submitPluginAdd() })
$('btn-pp-back').addEventListener('click', closePluginPage)
$('pp-retry').addEventListener('click', () => {
  if (PLUGIN_PAGE.item) void openPluginPage(PLUGIN_PAGE.item, PLUGIN_PAGE.page, { view: PLUGIN_PAGE.view })
})
$('pp-back-detail').addEventListener('click', () => closePluginPage())
$('btn-skill-add-back').addEventListener('click', () => { void openPlugins() })
$('btn-skill-back').addEventListener('click', () => { void openPlugins() })
$('btn-connector-back').addEventListener('click', () => { void openPlugins() })
$('skill-toggle').addEventListener('click', () => { if (SKILL_VIEW.item) void skillToggle(SKILL_VIEW.item, !SKILL_VIEW.item.enabled) })
$('sk-submit').addEventListener('click', () => { void submitSkillAdd() })
$('skp-confirm').addEventListener('click', () => { void confirmSkillInstall() })
$('btn-skill-preview-back').addEventListener('click', () => showScreen('skill-add'))
/* ── 分享记录 ── */
$('btn-shares-back').addEventListener('click', () => go('me'))
$('btn-saved-back').addEventListener('click', () => go('me'))
$('btn-saved-clear').addEventListener('click', () => clearSaved())
$('btn-task-back').addEventListener('click', () => go('chat'))
$('btn-task-more').addEventListener('click', openTaskMenu)
$('btn-view-more').addEventListener('click', () => openViewActions())
$('view-share').addEventListener('click', () => nativeFileAction('share'))
$('view-open').addEventListener('click', () => nativeFileAction('open'))

/* ── 通知 ── */
$('btn-notice-back').addEventListener('click', () => go('me'))

/* ── 本机诊断 ── */
$('btn-diag-back').addEventListener('click', () => go('me'))
$('btn-diag-copy').addEventListener('click', () => { void copyDiag() })

/* ── 朗读与声音 ── */
$('btn-voice-back').addEventListener('click', () => go('me'))
$('btn-voice-new').addEventListener('click', openVoiceNew)
$('vp-cancel').addEventListener('click', closeVoiceNew)
$('vp-ok').addEventListener('click', () => { void submitVoiceNew() })
$('vp-mask').addEventListener('click', (e) => { if (e.target === $('vp-mask')) closeVoiceNew() })
$('vp-desc').addEventListener('input', () => {
  $('vp-count').textContent = `${$('vp-desc').value.length} / 200`
})
$('vp-desc').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeVoiceNew()
})
$('rn-cancel').addEventListener('click', closeRename)
$('rn-ok').addEventListener('click', () => { void submitRename() })
$('rn-mask').addEventListener('click', (e) => { if (e.target === $('rn-mask')) closeRename() })
$('rn-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); void submitRename() }
  if (e.key === 'Escape') closeRename()
})

$('btn-chat-new').addEventListener('click', () => {
  // 已经是空白新对话（可能已经打了半句话）：不清空，只把光标放回输入框
  const empty = document.querySelectorAll('#msgs .msg').length === 0
  if (!S.sessionId && empty) { $('input').focus({ preventScroll: true }); return }
  openChat(null)
})

/* ── §282 语音通话：豆包顶上那颗电话是「实时语音对话」，不是「按住说话」的入口。
   EAB 没有双工音频通道，这里用自动轮次把它接成免提对讲：
   听（静音自动断句）→ 转写 → 自动发 → 等回答 → 自动读 → 接着听；说话或点圆随时打断朗读。
   通话期间麦克风只申请一次（voiceStopNodes(keep) 留着轨道），每轮只重开采集门控。 */
const CALL = {
  on: false,
  phase: '',
  muted: false,
  sub: prefGet('call.sub', '1') !== '0',
  timer: 0,
  heard: false,
  heardAt: 0,
  segAt: 0,
  /* §291 摄像头：流只有一条，关的时候一定 stop 掉，不能挂着占镜头 */
  cam: false,
  camStream: null,
  camBusy: false,
  torch: false,
  torchOk: false,
  /* §292 用哪颗镜头：起手前置（看人），点画面换后置（看东西） */
  facing: 'user',
  /* §291 情景：只改这一通里说话的口径，跟着偏好走，下次进来还是它 */
  scene: prefGet('call.scene', 'chat') || 'chat',
  /* §294 控件显隐：视频态点一下画面就把上下两排收起来，只看整幅取景；再点回来。
     闲着 4.5s 自己收，跟豆包一样"画面归画面，控件要时再出来" */
  chrome: true,
  chromeTimer: 0,
}

/* §291 照豆包顶上那颗：选一个情景，这一通里 AI 就按它接话 */
const CALL_SCENES = [
  { id: 'chat', label: '日常聊天', desc: '随口聊，答得短' },
  { id: 'coach', label: '口语陪练', desc: '帮你把话说顺' },
  { id: 'interview', label: '面试练习', desc: '当面试官一个个问' },
  { id: 'focus', label: '专注工作', desc: '只说要紧的，不寒暄' },
]

function callSceneOf(id) {
  return CALL_SCENES.find((s) => s.id === id) || CALL_SCENES[0]
}

const CALL_LABEL = { listen: '正在听…', busy: '正在转写…', think: '正在回复…', talk: '正在说…', mute: '麦克风已关' }

function paintCall() {
  const layer = $('call-layer')
  if (!layer) return
  layer.dataset.phase = CALL.phase || 'listen'
  // §288 字幕：开着才显示最近一句，关掉只是把那一行收起来，转写本身照跑
  layer.dataset.sub = CALL.sub ? 'on' : 'off'
  const cc = $('call-cc')
  if (cc) cc.setAttribute('aria-pressed', CALL.sub ? 'true' : 'false')
  const label = $('call-state')
  if (label) label.textContent = CALL_LABEL[CALL.phase] || '正在听…'
  const mic = $('call-mic')
  if (mic) {
    mic.classList.toggle('is-off', CALL.muted)
    mic.setAttribute('aria-pressed', CALL.muted ? 'false' : 'true')
    mic.setAttribute('aria-label', CALL.muted ? '打开麦克风' : '关闭麦克风')
  }
  // §291 摄像头与闪光灯：开着是主态，关着只是变淡，不换图标
  const cam = $('call-cam')
  if (cam) {
    // §296 看不见图的模型就不给这颗：开了也只能自己看，那是颗假键
    cam.hidden = !callVision().canSee
    cam.classList.toggle('is-off', !CALL.cam)
    // §294 开着才是主键（白底深图标）；关着只是一颗普通键
    cam.classList.toggle('is-on', CALL.cam)
    cam.setAttribute('aria-pressed', CALL.cam ? 'true' : 'false')
    cam.setAttribute('aria-label', CALL.cam ? '关闭摄像头' : '打开摄像头')
  }
  // §294 换镜头挪到右上，只有开着取景才有"换"这回事
  const flip = $('call-flip')
  if (flip) flip.hidden = !CALL.cam
  // §294 没取景就没有"只看画面"这回事：控件必须留着
  layer.classList.toggle('is-bare', Boolean(CALL.cam) && !CALL.chrome)
  const torch = $('call-torch')
  if (torch) {
    // 摄像头没开就别拿闪光灯晃人，这一步也顺手挡住"点了没反应"的空按钮
    torch.hidden = !(CALL.cam && CALL.torchOk)
    torch.classList.toggle('is-off', !CALL.torch)
    torch.setAttribute('aria-pressed', CALL.torch ? 'true' : 'false')
    torch.setAttribute('aria-label', CALL.torch ? '关闭闪光灯' : '打开闪光灯')
  }
  const scene = $('call-scene-t')
  if (scene) scene.textContent = callSceneOf(CALL.scene).label
}

/** §294 控件显隐：有取景时整屏交给画面，上下两排收起来；
    唤出来以后 4.5s 没人动就自己收（只在这种"纯看画面"的阶段收，转写/回复时不抢） */
function callChromeSet(show, opts) {
  CALL.chrome = Boolean(show)
  const layer = $('call-layer')
  if (layer) layer.classList.toggle('is-bare', Boolean(CALL.cam) && !CALL.chrome)
  clearTimeout(CALL.chromeTimer)
  CALL.chromeTimer = 0
  const idleOk = opts?.idle !== false
  const quiet = CALL.phase === 'listen' || CALL.phase === 'talk'
  if (idleOk && CALL.chrome && CALL.cam && CALL.on && quiet) {
    CALL.chromeTimer = setTimeout(() => {
      if (CALL.on && CALL.cam) callChromeSet(false, { idle: false })
    }, 4500)
  }
}

/** §293 取景要多少像素：后摄是"举着东西给它看"，得上高一点字才认得出；
    前置看人，1280 那一档就够，省电也省上行 */
function callCamConstraints(facing) {
  const big = facing === 'environment'
  return {
    video: {
      facingMode: { ideal: facing },
      width: { ideal: big ? 1920 : 1280 },
      height: { ideal: big ? 1440 : 960 },
    },
  }
}

/** §292 挂上一条流：预览、镜子、闪光灯能力都在这里落，前摄后摄共用同一条路 */
async function callCamApply(stream) {
  const v = $('call-video')
  if (v) {
    v.srcObject = stream
    // 后摄不翻：举着手机拍文件、拍设备时，镜子画面会把字反过来
    v.classList.toggle('is-rear', CALL.facing !== 'user')
    try { await v.play() } catch { /* 自动播被挡就等下一次 play */ }
  }
  const track = stream.getVideoTracks?.()[0]
  const caps = (track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : null) || {}
  CALL.torchOk = Boolean(caps.torch)
  CALL.torch = false
  $('call-layer')?.classList.add('has-video')
  paintCall()
  // §294 一开取景就把控件摆出来，4.5s 后自己收
  callChromeSet(true)
}

/** 开摄像头：一条流、镜子画面，顺带问一句这台机器有没有闪光灯 */
async function callCamOn() {
  if (!CALL.on || CALL.camBusy || CALL.cam) return
  // §296 看不见图的模型：这颗键根本不出现，别的入口也进不来
  if (!callVision().canSee) return
  if (!navigator.mediaDevices?.getUserMedia) { toast('这台设备打不开摄像头'); return }
  CALL.camBusy = true
  try {
    const stream = await navigator.mediaDevices.getUserMedia(callCamConstraints(CALL.facing))
    if (!CALL.on) { stream.getTracks().forEach((t) => { try { t.stop() } catch { /* ignore */ } }); return }
    CALL.camStream = stream
    CALL.cam = true
    await callCamApply(stream)
  } catch (err) {
    // 用户自己拒了权限、或者这台机器没有后摄，都只是开不了，不拦着继续说话
    toast(/denied|NotAllowed/i.test(String(err?.name || err)) ? '没给摄像头权限' : '摄像头打不开')
  } finally {
    CALL.camBusy = false
  }
}

function callCamOff() {
  const stream = CALL.camStream
  CALL.camStream = null
  CALL.cam = false
  CALL.torch = false
  // 挂断后下一通仍从前摄起步，别记住上一次是后摄
  CALL.facing = 'user'
  if (stream) stream.getTracks().forEach((t) => { try { t.stop() } catch { /* ignore */ } })
  const v = $('call-video')
  if (v) {
    try { v.pause() } catch { /* ignore */ }
    v.srcObject = null
    v.classList.remove('is-rear')
  }
  const layer = $('call-layer')
  layer?.classList.remove('has-video', 'is-bare')
  clearTimeout(CALL.chromeTimer)
  CALL.chromeTimer = 0
  CALL.chrome = true
  paintCall()
}

/** §292 换镜头：举着手机让它看东西时得用后摄。点画面就换，换不动的机器当场说清楚 */
async function callCamFlip() {
  if (!CALL.on || !CALL.cam || CALL.camBusy) return
  const want = CALL.facing === 'user' ? 'environment' : 'user'
  const prev = CALL.camStream
  const stopAll = (s) => s?.getTracks().forEach((t) => { try { t.stop() } catch { /* ignore */ } })
  CALL.camBusy = true
  try {
    // 单镜头的机器点了也没用：先说清楚，别让它变成一颗点不动的键
    const cams = navigator.mediaDevices?.enumerateDevices
      ? (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput')
      : []
    if (cams.length === 1) { toast('这台机器只有一个镜头'); return }
    const stream = await navigator.mediaDevices.getUserMedia(callCamConstraints(want))
    const track = stream.getVideoTracks?.()[0]
    const got = (track && typeof track.getSettings === 'function' ? track.getSettings()?.facingMode : '') || ''
    if (got && got !== want) {
      // 系统没按我们要的给：旧流还留着，先把新流关掉再说切不过去
      stopAll(stream)
      toast('这台机器切不到另一个镜头')
      return
    }
    if (!CALL.on) { stopAll(stream); return }
    CALL.camStream = stream
    CALL.facing = want
    // 新的挂上再关旧的，中间不黑一帧
    await callCamApply(stream)
    if (prev && prev !== stream) stopAll(prev)
    toast(want === 'environment' ? '用的是后置镜头' : '用的是前置镜头')
  } catch (err) {
    toast(/denied|NotAllowed/i.test(String(err?.name || err)) ? '没给摄像头权限' : '切不到另一个镜头')
  } finally {
    CALL.camBusy = false
  }
}

function callCamToggle() {
  if (CALL.cam) callCamOff()
  else void callCamOn()
}

/** 闪光灯：只有摄像头开着、且这台机器的后摄报了 torch 才给按 */
async function callTorchToggle() {
  const track = CALL.camStream?.getVideoTracks?.()[0]
  if (!track || !CALL.torchOk) return
  const want = !CALL.torch
  try {
    await track.applyConstraints({ advanced: [{ torch: want }] })
    CALL.torch = want
  } catch {
    CALL.torch = false
    CALL.torchOk = false
    toast('这台机器的闪光灯不受控')
  }
  paintCall()
}

/** 摄像头开着就抓一帧：跟这句话一起发出去，AI 才看得见你说的东西。
    §295 这一帧是「临时画面」：只随这一轮进模型，不落云空间、不写本机库、不进消息气泡（照豆包） */
async function callShot() {
  const v = $('call-video')
  if (!CALL.cam || !v || !v.videoWidth) return null
  // 当前这一通看不见图就别抓：发过去只会换来一句空回答，人还以为它真看见了
  if (!callVision().canSee) return null
  // §293 后摄抓大一点：一张 A4 单据压到 720 长边，正文一行只剩几个像素高，模型认不出；
  // 前置看人不需要这个精度，仍旧 720，省一次上行
  const long = CALL.facing === 'environment' ? 1080 : 720
  const side = Math.max(v.videoWidth, v.videoHeight)
  const scale = Math.min(1, long / side)
  const w = Math.max(1, Math.round(v.videoWidth * scale))
  const h = Math.max(1, Math.round(v.videoHeight * scale))
  const cv = document.createElement('canvas')
  cv.width = w
  cv.height = h
  const g = cv.getContext('2d')
  if (!g) return null
  // 预览的镜像是 CSS 翻的，drawImage 取到的本来就是别人看到的样子，这里不要再翻一次
  g.drawImage(v, 0, 0, w, h)
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', CALL.facing === 'environment' ? 0.86 : 0.82))
  if (!blob) return null
  let dataUrl = ''
  try { dataUrl = await blobToDataUrl(blob) } catch { dataUrl = '' }
  if (!dataUrl) return null
  // 直接带 dataUrl 随这一条请求走：消息附件那条路会把帧存进云空间、还会在气泡里画出来，
  // 豆包那边对话里是不留截图的，这里只让它当这一轮的"眼睛"
  return {
    id: attachId(),
    ephemeral: true,
    name: '通话画面.jpg',
    size: blob.size,
    type: 'image/jpeg',
    isImage: true,
    dataUrl,
    localId: '',
    workspaceFileId: '',
    relPath: '',
  }
}

function openSceneSheet() {
  // §294 面板开着的时候控件不能缩回去，否则点完找不到自己按了哪
  callChromeSet(true, { idle: false })
  openSheet(CALL_SCENES.map((s) => ({
    label: s.label,
    desc: s.desc,
    on: s.id === CALL.scene,
    onClick: () => {
      CALL.scene = s.id
      prefSet('call.scene', s.id)
      paintCall()
    },
  })))
  const btn = $('call-scene')
  if (btn) btn.setAttribute('aria-expanded', 'false')
}

function setCallLine(text) {
  const el = $('call-line')
  if (el) el.textContent = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160)
}

/** 最后一条有正文的回答（末尾可能挂着还没写字的流式气泡） */
function lastAnswerNode() {
  const all = [...$('msgs').querySelectorAll('.msg.ai')]
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (messageTextOf(all[i])) return all[i]
  }
  return null
}

function openCall() {
  if (CALL.on) return
  if (!voiceSupported()) { toast('这台设备没有可用的麦克风'); return }
  if (!S.catalog) { toast('能力还没取到，稍后再说'); return }
  if (!S.catalog.transcribe?.available) { toast('这台电脑还没接语音转写'); return }
  CALL.on = true
  CALL.muted = false
  CALL.heard = false
  drawerApi.close(false)
  try { $('input').blur() } catch { /* ignore */ }
  const layer = $('call-layer')
  if (layer) layer.hidden = false
  document.body.classList.add('is-call')
  setCallLine('')
  CALL.phase = 'listen'
  paintCall()
  clearInterval(CALL.timer)
  CALL.timer = setInterval(callTick, 200)
  // §284 先试双工：连上就是边说边听，连不上（服务端老版本 / 没配语音模型）退回自动轮次
  void (async () => {
    const up = await duplexOpen()
    if (!CALL.on) return
    if (up) return
    void callListen()
  })()
}

function closeCall() {
  if (!CALL.on) return
  CALL.on = false
  clearInterval(CALL.timer)
  CALL.timer = 0
  CALL.phase = ''
  // §295 挂断就把没发出去的那一帧扔掉：它是挂断前一瞬的画面，留着只会被下一句带走
  S.liveFrame = null
  // §291 挂断把镜头也放掉：不能留着一条活着的流在后台亮着
  callCamOff()
  duplexClose()
  stopSpeech()
  if (V.rec) stopVoice(true)
  else voiceStopNodes()
  DUPLEX.lastFinal = ''
  const layer = $('call-layer')
  if (layer) layer.hidden = true
  document.body.classList.remove('is-call')
}

/** 麦克风还开着时接着收：只把采集状态重置一遍，不再申请一次权限 */
function callResetVoice() {
  V.rec = true
  V.clickAt = Date.now()
  V.startedAt = 0
  V.segLen = Math.round(V.rate * (VOICE_SEG_FIRST_MS / 1000))
  V.buf = []
  V.bufLen = 0
  V.q = []
  V.got = 0
  V.errs = 0
  V.last = ''
  V.discard = false
  V.stopping = false
  V.autoSend = false
  V.busy = false
  V.peak = 0
  setVoiceBar('rec')
  $('voice-t').textContent = '0:00'
  clearInterval(V.timer)
  V.timer = setInterval(voiceTick, 200)
  startRecBars()
}

async function callListen() {
  if (!CALL.on) return
  if (CALL.muted) { CALL.phase = 'mute'; paintCall(); return }
  if (V.busy) return
  CALL.phase = 'listen'
  CALL.heard = false
  CALL.heardAt = 0
  CALL.segAt = Date.now()
  paintCall()
  if (V.rec) return
  const liveCtx = V.ctx && V.stream && V.stream.getAudioTracks().some((t) => t.readyState === 'live')
  if (liveCtx) { callResetVoice(); return }
  await startVoice()
  if (!CALL.on) return
  if (!V.rec) {
    CALL.phase = ''
    const el = $('call-state')
    if (el) el.textContent = '麦克风没打开'
    const mic = $('call-mic')
    if (mic) mic.classList.add('is-off')
  }
}

/** 200ms 一拍：靠响度判「说完了」。说完停 0.9s 就收口，一直没声 12s 也收，免得干等 */
function callTick() {
  if (!CALL.on || CALL.phase !== 'listen' || !V.rec) return
  const now = Date.now()
  if ((V.level || 0) > 0.09) { CALL.heard = true; CALL.heardAt = now }
  const quiet = now - (CALL.heardAt || CALL.segAt || now)
  if (CALL.heard && quiet >= 900) { callCut(); return }
  if (!CALL.heard && now - (CALL.segAt || now) >= 12000) callCut()
}

function callCut() {
  if (!V.rec) return
  CALL.phase = 'busy'
  paintCall()
  stopVoice(false)
}

/** 发出去之后等这一轮的新回答，拿到就念，念完接着听 */
function callAfterSend() {
  const before = lastAnswerNode()
  CALL.phase = 'think'
  paintCall()
  void callWaitReply(before)
}

async function callWaitReply(before) {
  const started = Date.now()
  while (CALL.on && Date.now() - started < 120000) {
    const node = lastAnswerNode()
    if (node && node !== before && !S.streaming) break
    await sleep(200)
  }
  if (!CALL.on) return
  const node = lastAnswerNode()
  if (!node || node === before) { void callListen(); return }
  const text = messageTextOf(node)
  setCallLine(text)
  if (!speechReady()) { void callListen(); return }
  CALL.phase = 'talk'
  paintCall()
  await speakText(null, text, node)
  if (!CALL.on) return
  // 念的途中被点停/被打断：接管权已经在那边了，这里不再开麦
  if (CALL.phase !== 'talk') return
  void callListen()
}

/* ── §284 语音双工：一条 WebSocket 同时走「上行麦克风」和「下行朗读」。
   §282 的自动轮次是一问一答：它说完你才能说，你说话它只能闭嘴等。豆包那种电话是两个方向叠着走——
   它念的时候麦克风也开着，你一开口它立刻停（能插话），你的半句话还能先上屏（边说边听）。
   所以这里换一条长连接：上行 PCM 一直发，下行 TTS 的 PCM 一直收，服务端做 VAD + 转写。
   连不上（服务端还是老版本、或没配语音模型）就退回 §282 的自动轮次，通话不会因此变成不能用。 */
const DUPLEX = {
  ws: null,
  on: false,
  opening: false,
  rate: 24000,     // 下行 PCM 采样率，以服务端 tts.start 报的为准
  next: 0,         // 下一段该排在 AudioContext 时间轴的哪个点
  nodes: [],
  playing: false,
  seq: 0,
  ctx: null,       // 放朗读声音的那条 AudioContext（跟采集那条分开）
  mic: null,       // { stream, ctx, node, src, mute }
  drain: 0,
  lastFinal: '',
}

function duplexUrl() {
  if (!API_BASE) return ''
  const base = API_BASE.replace(/^http/i, 'ws')
  const params = []
  const token = getToken()
  // 浏览器（和壳里的 WebView）给 WebSocket 加不了 Authorization 头，只能把会话挂在查询串上。
  // 代价是 token 会进服务端访问日志；本机/局域网自部署可以接受，公网部署应改成一次性票据。
  if (token) params.push('token=' + encodeURIComponent(token))
  if (DEV_AS) params.push('as=' + encodeURIComponent(DEV_AS))
  return base + '/api/voice/duplex' + (params.length ? '?' + params.join('&') : '')
}

function duplexSend(payload) {
  const ws = DUPLEX.ws
  if (!ws || ws.readyState !== 1) return false
  try { ws.send(JSON.stringify(payload)); return true } catch { return false }
}

/** 连上去等握手：超时就当这台服务没有双工通道，交给自动轮次 */
function duplexOpen() {
  if (DUPLEX.on) return Promise.resolve(true)
  if (DUPLEX.opening) return Promise.resolve(false)
  const url = duplexUrl()
  if (!url) return Promise.resolve(false)
  DUPLEX.opening = true
  return new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      DUPLEX.opening = false
      resolve(ok)
    }
    let ws
    try { ws = new WebSocket(url) } catch { done(false); return }
    ws.binaryType = 'arraybuffer'
    DUPLEX.ws = ws
    const timer = setTimeout(() => {
      if (DUPLEX.on) return
      try { ws.close() } catch { /* ignore */ }
      DUPLEX.ws = null
      done(false)
    }, 1800)
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') { duplexPlayChunk(ev.data); return }
      let frame
      try { frame = JSON.parse(ev.data) } catch { return }
      if (frame.t === 'ready') {
        clearTimeout(timer)
        DUPLEX.on = true
        CALL.phase = 'listen'
        paintCall()
        void duplexMicStart()
        done(true)
        return
      }
      duplexFrame(frame)
    }
    ws.onerror = () => {
      clearTimeout(timer)
      if (!DUPLEX.on) { DUPLEX.ws = null; done(false) }
    }
    ws.onclose = () => {
      clearTimeout(timer)
      const was = DUPLEX.on
      DUPLEX.on = false
      DUPLEX.ws = null
      duplexMicStop()
      duplexPlayStop()
      if (!settled) done(false)
      // 自己不在通话里了才算掉线，否则交给用户挂断
      if (was && CALL.on) {
        CALL.phase = ''
        const el = $('call-state')
        if (el) el.textContent = '连接断了'
      }
    }
  })
}

function duplexClose() {
  const ws = DUPLEX.ws
  DUPLEX.on = false
  DUPLEX.ws = null
  duplexMicStop()
  duplexPlayStop()
  clearTimeout(DUPLEX.drain)
  DUPLEX.drain = 0
  if (ws) { try { ws.close() } catch { /* ignore */ } }
}

/* ── 上行：麦克风 → 16k 单声道 s16le → 二进制帧 ── */

function duplexResample(input, inRate) {
  if (!inRate || inRate === 16000) return input
  const ratio = inRate / 16000
  const out = new Float32Array(Math.max(0, Math.floor(input.length / ratio)))
  for (let i = 0; i < out.length; i += 1) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = start; j < end; j += 1) sum += input[j]
    out[i] = sum / Math.max(1, end - start)
  }
  return out
}

async function duplexMicStart() {
  if (DUPLEX.mic) return true
  if (!DUPLEX.on || CALL.muted) return false
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (!DUPLEX.on || CALL.muted) { stream.getTracks().forEach((t) => t.stop()); return false }
    const Ctx = window.AudioContext || window.webkitAudioContext
    const ctx = new Ctx()
    const src = ctx.createMediaStreamSource(stream)
    const node = ctx.createScriptProcessor(4096, 1, 1)
    // 这一步只是让采集节点被浏览器跑起来，声音不能再回扬声器（否则自己听自己）
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.onaudioprocess = (e) => {
      if (!DUPLEX.on || CALL.muted) return
      const input = e.inputBuffer.getChannelData(0)
      let peak = 0
      for (let i = 0; i < input.length; i += 1) {
        const v = input[i] < 0 ? -input[i] : input[i]
        if (v > peak) peak = v
      }
      // 它正在念的时候，上行只放"确实有人在说话"的音量过去：
      // 回声消除之后剩下的残响别拿去撞服务端的开口阈值，否则它会被自己的声音打断
      if (DUPLEX.playing && peak < 0.05) return
      const pcm16 = duplexResample(input, ctx.sampleRate)
      const out = new Int16Array(pcm16.length)
      for (let i = 0; i < pcm16.length; i += 1) {
        const v = pcm16[i] < -1 ? -1 : pcm16[i] > 1 ? 1 : pcm16[i]
        out[i] = Math.round(v * 32767)
      }
      const ws = DUPLEX.ws
      if (ws && ws.readyState === 1) {
        try { ws.send(out.buffer) } catch { /* 断了由 onclose 收尾 */ }
      }
    }
    src.connect(node)
    node.connect(mute)
    mute.connect(ctx.destination)
    DUPLEX.mic = { stream, ctx, node, src, mute }
    return true
  } catch {
    return false
  }
}

function duplexMicStop() {
  const mic = DUPLEX.mic
  DUPLEX.mic = null
  if (!mic) return
  try { mic.node.onaudioprocess = null } catch { /* ignore */ }
  try { mic.node.disconnect() } catch { /* ignore */ }
  try { mic.src.disconnect() } catch { /* ignore */ }
  try { mic.mute.disconnect() } catch { /* ignore */ }
  try { mic.stream.getTracks().forEach((t) => t.stop()) } catch { /* ignore */ }
  try { void mic.ctx.close() } catch { /* ignore */ }
}

/* ── 下行：服务端推来的 PCM 拆进播放队列，一段接一段不留缝 ── */

function duplexPlayCtx() {
  if (!DUPLEX.ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext
    DUPLEX.ctx = new Ctx()
  }
  if (DUPLEX.ctx.state === 'suspended') void DUPLEX.ctx.resume()
  return DUPLEX.ctx
}

function duplexPlayChunk(buffer) {
  if (!buffer || !buffer.byteLength) return
  const ctx = duplexPlayCtx()
  const samples = new Int16Array(buffer)
  if (!samples.length) return
  const audio = ctx.createBuffer(1, samples.length, DUPLEX.rate || 24000)
  const channel = audio.getChannelData(0)
  for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768
  const src = ctx.createBufferSource()
  src.buffer = audio
  src.connect(ctx.destination)
  const now = ctx.currentTime
  // 排在上一段后面；落后了（卡顿/切后台回来）就重新贴到当下，别把积压一次性倒出来
  const at = DUPLEX.next > now + 0.02 ? DUPLEX.next : now + 0.02
  src.start(at)
  DUPLEX.next = at + audio.duration
  DUPLEX.nodes.push(src)
  DUPLEX.playing = true
  src.onended = () => {
    const i = DUPLEX.nodes.indexOf(src)
    if (i >= 0) DUPLEX.nodes.splice(i, 1)
    if (DUPLEX.nodes.length === 0) DUPLEX.playing = false
  }
  CALL.phase = 'talk'
  paintCall()
}

function duplexPlayStop() {
  const nodes = DUPLEX.nodes.slice()
  DUPLEX.nodes.length = 0
  DUPLEX.playing = false
  DUPLEX.next = 0
  for (const node of nodes) {
    try { node.onended = null } catch { /* ignore */ }
    try { node.stop() } catch { /* ignore */ }
  }
}

/** 念完了：队列排空就把相位放回"正在听" */
function duplexPlayDrain() {
  clearTimeout(DUPLEX.drain)
  const ctx = DUPLEX.ctx
  const left = ctx && DUPLEX.next ? Math.max(0, (DUPLEX.next - ctx.currentTime) * 1000) + 120 : 0
  DUPLEX.drain = setTimeout(() => {
    DUPLEX.drain = 0
    if (!DUPLEX.on || !CALL.on) return
    if (DUPLEX.playing) { duplexPlayDrain(); return }
    if (CALL.phase === 'talk') { CALL.phase = 'listen'; paintCall() }
  }, Math.min(8000, Math.max(0, left)))
}

/* ── 帧分发 ── */

function duplexFrame(frame) {
  switch (frame.t) {
    case 'vad': {
      if (!CALL.on) return
      if (frame.speaking) {
        // 你开口了：它立刻闭嘴，界面回到"正在听"，不等它把这一句念完
        if (DUPLEX.playing) duplexPlayStop()
        clearTimeout(DUPLEX.drain)
        DUPLEX.drain = 0
        CALL.phase = 'listen'
        paintCall()
      }
      return
    }
    case 'barge': {
      duplexPlayStop()
      clearTimeout(DUPLEX.drain)
      DUPLEX.drain = 0
      CALL.phase = 'listen'
      paintCall()
      return
    }
    case 'asr.partial': {
      if (!CALL.on) return
      DUPLEX.lastFinal = ''
      setCallLine(frame.text)
      CALL.phase = 'listen'
      paintCall()
      return
    }
    case 'asr.final': {
      if (!CALL.on) return
      const text = String(frame.text || '').trim()
      if (!text) return
      // 同一句被服务端重复定稿（网络重发/连着两个静音点）只发一次，别把同一句话问两遍
      if (text === DUPLEX.lastFinal) return
      DUPLEX.lastFinal = text
      duplexAsk(text)
      return
    }
    case 'tts.start': {
      DUPLEX.rate = Number(frame.sampleRate) || 24000
      DUPLEX.next = 0
      CALL.phase = 'talk'
      paintCall()
      return
    }
    case 'tts.end': {
      duplexPlayDrain()
      return
    }
    case 'error': {
      const el = $('call-state')
      if (el) el.textContent = String(frame.message || '语音通道出错')
      return
    }
    default:
      return
  }
}

/** 定稿的一句：当成用户说的话发出去，等回答生成完再让它念 */
function duplexAsk(text) {
  if (!CALL.on || !DUPLEX.on) return
  CALL.phase = 'think'
  paintCall()
  setCallLine(text)
  const before = lastAnswerNode()
  void (async () => {
    // §291 开了摄像头就顺手抓一帧：这一句话指着什么，AI 这边得看得见
    const shot = await callShot().catch(() => null)
    if (!CALL.on) return
    sendTurn(text, shot ? [shot] : [], { scene: CALL.scene, live: true })
    void duplexReply(before)
  })()
}

async function duplexReply(before) {
  const started = Date.now()
  while (CALL.on && DUPLEX.on && Date.now() - started < 120000) {
    const node = lastAnswerNode()
    if (node && node !== before && !S.streaming) break
    await sleep(200)
  }
  if (!CALL.on || !DUPLEX.on) return
  const node = lastAnswerNode()
  if (!node || node === before) { CALL.phase = 'listen'; paintCall(); return }
  const text = messageTextOf(node)
  if (!text) { CALL.phase = 'listen'; paintCall(); return }
  setCallLine(text)
  if (!speechReady()) { CALL.phase = 'listen'; paintCall(); return }
  DUPLEX.seq += 1
  CALL.phase = 'talk'
  paintCall()
  if (!duplexSend({ t: 'say', id: 'a' + DUPLEX.seq, text })) { CALL.phase = 'listen'; paintCall() }
}

/* §281 页头右侧两颗（照豆包）：电话进通话层，喇叭是「语音播报」。
   §283 喇叭语义改对了：豆包那颗不是「念这一条」，是个**自动播报开关** ——
   开着（蓝色、带波纹）每条回答答完自动念；关着（黑、带斜杠）一声不出。
   单条朗读还在长按动作表里，两条路互不影响。 */
const AUTOSPEAK_KEY = 'eab.speech.auto'
const AUTOSPEAK = { on: false }
try { AUTOSPEAK.on = localStorage.getItem(AUTOSPEAK_KEY) === '1' } catch { /* 存不进去就当关着 */ }

function lastAiMessage() {
  const list = $('msgs').querySelectorAll('.msg.ai')
  return list.length ? list[list.length - 1] : null
}

function paintHeadSpeak() {
  const btn = $('btn-chat-speak')
  if (!btn) return
  const on = AUTOSPEAK.on
  btn.classList.toggle('is-on', on)
  btn.setAttribute('aria-pressed', on ? 'true' : 'false')
  btn.setAttribute('aria-label', on ? '关闭语音播报' : '开启语音播报')
}

/** 开关自动播报：状态存本机，下次进 App 还认。
    打开时顺手把刚答完那条念了 —— 点了没声音会让人以为没生效 */
function setAutoSpeak(on, opts = {}) {
  AUTOSPEAK.on = Boolean(on)
  try { localStorage.setItem(AUTOSPEAK_KEY, AUTOSPEAK.on ? '1' : '0') } catch { /* ignore */ }
  paintHeadSpeak()
  if (!AUTOSPEAK.on) {
    if (TTS.playing) stopSpeech()
    return
  }
  if (!opts.speakNow || CALL.on) return
  const node = lastAiMessage()
  if (!node || node.dataset.spoken === '1') return
  const text = messageTextOf(node)
  if (!text.trim()) return
  autoSpeakAnswer(text, node)
}

/** 一条回答答完：开着开关就念。同一颗气泡只念一次；通话层自己会念，这里让路 */
function autoSpeakAnswer(text, node) {
  if (!AUTOSPEAK.on || CALL.on) return
  const body = String(text || '').trim()
  if (!body) return
  if (node) {
    if (node.dataset.spoken === '1') return
    node.dataset.spoken = '1'
  }
  void speakText(null, body, node || null)
}

$('btn-chat-call').addEventListener('click', () => {
  drawerApi.close(false)
  openCall()
})

$('call-hang').addEventListener('click', closeCall)

// §288 右上那颗字幕：关掉只收最近一句，转写与对话不受影响
$('call-cc').addEventListener('click', () => {
  if (!CALL.on) return
  CALL.sub = !CALL.sub
  prefSet('call.sub', CALL.sub ? '1' : '0')
  paintCall()
})

// §291 底部两根：摄像头与闪光灯。都走真链路，拍到的画面会跟着这一句一起发出去
$('call-cam').addEventListener('click', () => {
  if (!CALL.on) return
  callCamToggle()
})

$('call-torch').addEventListener('click', () => {
  if (!CALL.on) return
  void callTorchToggle()
})

// §294 换镜头挪到右上：跟豆包同一处，点一下前后摄对调
$('call-flip')?.addEventListener('click', () => {
  if (!CALL.on) return
  void callCamFlip()
})

// §294 照豆包：点画面显隐控件。画面中间那块是被 .call-mid 盖住的（不是 veil），
// 所以监听挂在整个层上；落在上下两排键和中间那颗圆上的不算"点画面"
$('call-layer')?.addEventListener('click', (e) => {
  if (!CALL.on) return
  if (e.target.closest?.('.call-top, .call-foot, #call-orb')) return
  // 没取景时界面本身就是要看的东西，收起来等于把通话藏了
  if (!CALL.cam) return
  callChromeSet(!CALL.chrome)
})

// §291 左上那颗情景：换了只改这一通的说法口径，不影响已经说过的话
$('call-scene').addEventListener('click', () => {
  if (!CALL.on) return
  $('call-scene').setAttribute('aria-expanded', 'true')
  openSceneSheet()
})

// 点中间那颗圆：念的时候立刻插话，想的时候掐掉这一轮，正在听就手动收口
$('call-orb').addEventListener('click', () => {
  if (!CALL.on) return
  if (CALL.phase === 'talk') {
    // 双工下"插话"本来就是张嘴就行；点这一下是主动打断，把已经排进队列的声音清掉
    if (DUPLEX.on) { duplexPlayStop(); duplexSend({ t: 'abort' }) }
    stopSpeech()
    CALL.phase = 'listen'
    paintCall()
    if (!DUPLEX.on) void callListen()
    return
  }
  if (CALL.phase === 'think') { stopTurn(); return }
  if (CALL.phase === 'listen' && V.rec && CALL.heard) callCut()
})

$('call-mic').addEventListener('click', () => {
  if (!CALL.on) return
  CALL.muted = !CALL.muted
  if (CALL.muted) {
    CALL.phase = 'mute'
    stopSpeech()
    if (DUPLEX.on) {
      // 告诉服务端这一句别再攒了：静音期间没有音频，段会停在半截
      duplexSend({ t: 'listen', on: false })
      duplexMicStop()
    }
    if (V.rec) stopVoice(true)
    paintCall()
    return
  }
  if (DUPLEX.on) { duplexSend({ t: 'listen', on: true }); void duplexMicStart(); CALL.phase = 'listen'; paintCall(); return }
  void callListen()
})

$('btn-chat-speak').addEventListener('click', () => {
  if (!speechReady()) { toast('这台电脑还没接语音合成'); return }
  setAutoSpeak(!AUTOSPEAK.on, { speakNow: true })
})

$('btn-chat-more').addEventListener('click', () => {
  const items = []
  if (S.sessionId) {
    // 查找放第一位：它是"看这个对话"的动作，删除是"处理这个对话"，不该挨着
    items.push({ label: '在对话中查找', onClick: () => openFind() })
    items.push({
      label: '删除这个对话',
      danger: true,
      onClick: async () => {
        const id = S.sessionId
        // §200：本地先删，队列随后推
        dropSessionLocal(id)
        S.sessionId = null
        try { localStorage.removeItem(LAST_SESSION_KEY) } catch { /* ignore */ }
        await outboxAdd('del', id, {})
        // 删完还留在对话页：落到上一个会话，没有就开新的空对话
        landOnChat()
        toast(navigator.onLine === false ? '已删除，联网后同步' : '已删除')
        void outboxFlush()
      },
    })
  }
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
})

/* ── 会话内查找 ── */
$('find-input').addEventListener('input', (e) => scheduleFind(e.target.value))
$('find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    void findStep(e.shiftKey ? -1 : 1)
  }
  if (e.key === 'Escape') closeFind()
})
$('find-prev').addEventListener('click', () => { void findStep(-1) })
$('find-next').addEventListener('click', () => { void findStep(1) })
$('find-close').addEventListener('click', closeFind)

/* ── 草稿：每个会话各存一份。切会话、退到列表、杀掉进程再打开，没发出去的字都还在原位；
   顺带治住"在 A 里打了一半、切到 B 还能把 A 的字发出去"这个串台。 ── */
const DRAFT_KEY = 'eab.m.drafts'
const DRAFT_TTL = 7 * 24 * 60 * 60 * 1000
const DRAFT_MAX = 200
const DRAFT_CHARS = 8000
let draftTimer = 0

function readDrafts() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    const map = raw ? JSON.parse(raw) : {}
    return map && typeof map === 'object' ? map : {}
  } catch { return {} }
}

function writeDrafts(map) {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(map)) } catch { /* 隐私模式忽略 */ }
}

function draftKeyOf(sessionId) { return sessionId || 'new' }

function draftSave(sessionId, text) {
  clearTimeout(draftTimer)
  draftTimer = 0
  const key = draftKeyOf(sessionId)
  const body = String(text || '').slice(0, DRAFT_CHARS)
  const map = readDrafts()
  if (!body.trim()) delete map[key]
  else map[key] = { text: body, at: Date.now() }
  // 顺手把过期和超量的清掉，别让 localStorage 越攒越大
  const now = Date.now()
  for (const k of Object.keys(map)) {
    if (!map[k] || now - (Number(map[k].at) || 0) > DRAFT_TTL) delete map[k]
  }
  const extra = Object.keys(map)
    .sort((a, b) => (map[b].at || 0) - (map[a].at || 0))
    .slice(DRAFT_MAX)
  for (const k of extra) delete map[k]
  writeDrafts(map)
  draftPush(sessionId, body)
}

function draftQueue(sessionId, text) {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(() => draftSave(sessionId, text), 350)
}

/* ── 草稿上行：本机那份照旧先写，服务端那份慢一点推（2 秒一次的节流），
   离线时静默失败——草稿不能因为没网就丢在内存里 ── */
const DRAFT_PUSH_MS = 2000
const draftPushTimers = new Map()

function draftPush(sessionId, text) {
  const key = draftKeyOf(sessionId)
  const body = String(text || '')
  clearTimeout(draftPushTimers.get(key))
  draftPushTimers.set(key, setTimeout(() => {
    draftPushTimers.delete(key)
    const id = sessionId || 'new'
    const done = body.trim()
      ? api(`/api/chat/sessions/${encodeURIComponent(id)}/draft`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: body }),
      })
      : api(`/api/chat/sessions/${encodeURIComponent(id)}/draft`, { method: 'DELETE' })
    // 推失败不打扰用户：本机那份已经写好了，下次输入还会再推一遍
    done?.catch?.(() => {})
  }, DRAFT_PUSH_MS))
}

/** 打开会话时本机没有草稿，就把服务端那一份铺回输入框 */
async function draftPull(sessionId) {
  const key = draftKeyOf(sessionId)
  if (draftTake(sessionId)) return
  try {
    const res = await api(`/api/chat/sessions/${encodeURIComponent(sessionId || 'new')}/draft`)
    const text = String(res?.text || '')
    if (!text.trim()) return
    // 等这一趟回来的路上用户可能已经切走了，或者自己开始打字了：两种情况都别覆盖
    if (draftKeyOf(S.sessionId) !== key) return
    if ($('input').value.trim()) return
    composerWrite(text)
    draftSave(sessionId, text)
  } catch { /* 没登录态/离线时当作没有草稿 */ }
}

function draftTake(sessionId) {
  const entry = readDrafts()[draftKeyOf(sessionId)]
  return entry && typeof entry.text === 'string' ? entry.text : ''
}

/* 唯一发送入口：发送键、键盘回车、输入法"发送"都走这里 */
function sendNow() {
  // 生成中再按一次就是停止，跟输入框右侧那颗键同一个意思
  if (S.streaming) { stopTurn(); return }
  // 录音/转写没结束就发：先让它收口，收完这段自己再发一次（用户不用等一个来回）
  if (V.rec || V.busy) {
    if (!V.autoSend) { V.autoSend = true; stopVoice(false) }
    return
  }
  const input = $('input')
  // 发之前先把缓冲对齐一次：末尾可能还挂着输入法写错的一截（§135 之后屏幕上看不到它，但不能发出去）
  reconcileSplice(input, EDIT)
  const text = String(EDIT.v || '').trim()
  const pending = S.attachments || []
  // §295 通话里抓的那一帧只跟这一条走：发出去就清掉，不会粘到下一句上。
  // 没有文字就没有"这一句"可言，帧也不发（不然会冒出一个空气泡）
  const live = text && S.liveFrame ? [S.liveFrame] : []
  if (pending.some((a) => a.uploading && !a.offline)) { toast('附件还在上传，稍等一下'); return }
  if (!text && pending.length === 0 && live.length === 0) return
  S.liveFrame = null
  // §283 又要说新话了：上一条还在念就先停掉，别让两声叠在一起
  if (TTS.playing) stopSpeech()
  const attachments = [...pending, ...live]
  // 这里不能 revoke：刚发出去的气泡还在用这些本地缩略图
  S.attachments = []
  renderPending()
  input.value = ''
  draftSave(S.sessionId, '')
  S.ime = false
  editSync(input)
  autoGrow()
  // 在归档的会话里接着说，就当成"这条又活了"：悄悄放回列表，不给一句多余的提示
  const archived = S.sessionId ? S.archived.find((x) => x.id === S.sessionId) : null
  if (archived) void archiveSession(archived, false, true)
  // §291 通话里发出去的这一句带着当时选的情景：服务端按它换说话口径
  sendTurn(text, attachments, CALL.on ? { scene: CALL.scene, live: true } : {})
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault()
  sendNow()
})

/* §279 回车/换行一律当换行，不再发送。安卓软键盘的回车常常不给 keydown
   （key=Unidentified / keyCode=229），只走 beforeinput 的 insertLineBreak 或 insertText('\n')；
   这里既不拦也不当发送 —— 换行交给浏览器默认插入，再由 input 事件并进账本（跟粘贴同一条路）。
   发送只认 #btn-send 与全屏页那颗。 */

$('input').addEventListener('beforeinput', (e) => {
  const type = e.inputType || ''
  // 有的输入法不给 compositionstart，只在 beforeinput 里露一下"我在组词"
  if (type === 'insertCompositionText' && !S.ime) { S.ime = true; imeSnapshot(); syncSend() }
  // 编辑区是标准 contenteditable，加粗/斜体/粘样式这些入口直接掐掉，内容只留纯文本
  if (type.startsWith('format') || type === 'insertFromDrop' || type === 'insertFromYank') e.preventDefault()
})

/* 粘贴只取纯文本，且自己插：直接粘进来的 HTML 会带块级结构 */
$('input').addEventListener('paste', (e) => {
  const text = e.clipboardData?.getData('text/plain')
  if (typeof text !== 'string') return
  e.preventDefault()
  editorInsertText($('input'), text.replace(/\r\n?/g, '\n'))
})

$('input').addEventListener('scroll', () => syncLayerScroll($('input-mirror'), $('input')), { passive: true })
$('ef-input').addEventListener('scroll', () => syncLayerScroll($('ef-mirror'), $('ef-input')), { passive: true })
$('btn-plus').addEventListener('click', openAttachSheet)
  // §274 空输入时右侧那枚「＋」：跟相机键同一个弹层（拍照 / 相册 / 文件）
  $('btn-more').addEventListener('click', openAttachSheet)
$('to-bottom').addEventListener('click', jumpToLatest)
for (const id of ['pick-camera', 'pick-gallery', 'pick-file']) {
  $(id).addEventListener('change', (e) => {
    const files = e.target.files
    addLocalFiles(files)
    e.target.value = ''
  })
}
$('img-viewer').addEventListener('click', (e) => {
    if (e.target === $('img-viewer-img')) return
    closeImageViewer()
  })
$('chart-viewer').addEventListener('click', (e) => {
  // 图表本体要吃点击（放大/还原）和拖动，只有点黑边才关
  if (e.target.closest && e.target.closest('.md-chart')) return
  closeChartViewer()
})
$('chart-viewer-x').addEventListener('click', closeChartViewer)

$('input').addEventListener('focus', () => {
  $('field').classList.add('is-focus')
  // 失焦期间设置的落点（草稿回填、模板）在这里补上
  const p = EDITOR_PENDING.of($('input'))
  if (p) setEditorSelection($('input'), p.a, p.b)
  // 聚焦这一下也补一次（键盘弹起来之前，输入法已经建好连接，这里给它正确选区）
  requestAnimationFrame(() => { reassertCaret($('input')); paintMirror(EDIT.v) })
  // 光标只在聚焦时画（自绘的那个），所以聚焦即刻重画一次
  paintMirror(EDIT.v)
})
$('input').addEventListener('blur', () => {
  EDIT.want = -1
  $('field').classList.remove('is-focus')
  // 失焦时输入法一定结束了组词；这里兜住"没给 compositionend"的机型
  if (S.ime) { S.ime = false }
  // 失焦后先把缓冲对齐回模型，再重画（不再画光标）
  reconcileSplice($('input'), EDIT)
  autoGrow()
  paintMirror(EDIT.v)
})
// 点按落点在事件序列里出现在 focus 前后都有，单独记一行才看得出用户到底点在哪
$('input').addEventListener('pointerdown', () => { EDIT.want = -1 })
$('input').addEventListener('pointerup', () => {
  EDIT.want = -1
  // 浏览器这一拍才真正把光标放到手指下面，下一帧再补校准
  requestAnimationFrame(() => reassertCaret($('input')))
})
// 有的 WebView 只给 click/touchend 不给 pointerup：同样在这一拍把真实光标记下来
for (const ev of ['click', 'touchend']) {
  $('input').addEventListener(ev, () => requestAnimationFrame(() => reassertCaret($('input'))), { passive: true })
}


$('input').addEventListener('input', (e) => {
  // 有的输入法只给 input（isComposing 真）不给 compositionstart，这里补记，别让 S.ime 一直假
  if (e?.isComposing && !S.ime) { S.ime = true; imeSnapshot(); syncSend() }
  // 值变了就先按账本重新落位（§135）：这一步只改模型，显示层永远画在插入点上
  if (reconcileSplice($('input'), EDIT)) { EDIT.want = EDIT.a; return }
  editSync($('input'))
  EDIT.want = EDIT.a
  autoGrow()
})
// 打字就顺手记草稿：350ms 防抖，切会话/退列表/被杀都不会丢
$('input').addEventListener('input', () => draftQueue(S.sessionId, $('input').value))
/* 输入法组词期间，有的 ROM 上 textarea.value 要到上屏才更新，isComposing 也不可靠：
   自己记一份（S.ime）。组词时发送键先亮，别等上屏第一个字。 */
$('input').addEventListener('compositionstart', (e) => {
  S.ime = true
  imeSnapshot()
  syncSend()
})
$('input').addEventListener('compositionupdate', (e) => {
  S.ime = true
  syncSend()
})
/* 组词结束这一下，不少输入法是先把状态收掉、下一拍才把字写进 value，
   当场读只会读到最后一次的值 —— 发送键就一直灰着，要删一个字才亮。
   所以这里不当场读：下一帧和 80ms 后各补一次，另配一条轮询兜底。
   同一拍里再核一次上屏落点：中文候选被搬到末尾的就地放回去。 */
$('input').addEventListener('compositionend', (e) => {
  S.ime = false
  const committed = typeof e.data === 'string' ? e.data : ''
  requestAnimationFrame(() => { if (!imeRepair(committed)) autoGrow() })
  setTimeout(() => { if (!imeRepair(committed)) autoGrow() }, 80)
})
$('input').addEventListener('keydown', (e) => {
  EDIT.want = -1
  if (e.key !== 'Enter' || e.isComposing || S.ime || Number(e.keyCode) === 229) return
  // §279 回车只换行，不发送 —— 手机上手一抬就可能蹭到回车，豆包的做法是「发送只认那颗蓝药丸」。
  // 自己插一个真 \n（不经浏览器默认），光标落在换行之后；发送只走 #btn-send / 全屏页那颗。
  e.preventDefault()
  editorNewline($('input'))
  autoGrow()
})
// 组词中按下发送：先让输入法把候选上屏（blur），再发，否则发出去的是拼音
$('btn-send').addEventListener('click', () => {
  if (!S.ime) { sendNow(); return }
  $('input').blur()
  setTimeout(() => { S.ime = false; sendNow() }, 40)
})

/* 全屏编辑：入口按钮、完成、以及整屏这一层自己的落位 */
$('btn-expand').addEventListener('click', () => openExpand())
$('ef-close').addEventListener('click', () => closeExpand(true))
$('ef-send').addEventListener('click', () => efSend())
// 点面板外面（状态栏那一截遮罩）等于收起并回填，和豆包一致
$('ef').addEventListener('click', (e) => { if (e.target === $('ef')) closeExpand(true) })
const efInput = $('ef-input')

function editSyncEf() {
  const el = $('ef-input')
  if (!el) return
  EDIT_EF.v = String(el.value ?? '')
  const { a } = editorSelection(el)
  EDIT_EF.a = Math.max(0, Math.min(a, EDIT_EF.v.length))
}

efInput.addEventListener('input', (e) => {
  if (e?.isComposing && !S.ime) { S.ime = true; imeSnapshot() }
  if (reconcileSplice(efInput, EDIT_EF)) return
  editSyncEf()
  paintEf()
})
document.addEventListener('selectionchange', () => {
  if (document.activeElement !== efInput) return
  // 静默提交只留下这一条：先落位，再看光标
  if (reconcileSplice(efInput, EDIT_EF)) return
  if (efInput.isComposing || S.ime) return
  editSyncEf()
  paintEf()
})
efInput.addEventListener('focus', () => paintEf())
efInput.addEventListener('blur', () => { reconcileSplice(efInput, EDIT_EF); paintEf() })

/* 光标跟踪：值没变的选区变化才算"只是挪了光标"。正在组词时不认 —— 那时选区在输入法手里，
   它报的末尾位置正是我们要防的那个数。
   另外守一条：刚打完字光标就被甩到整段末尾（不是用户点/按出来的），说明插入点又被丢了，
   按打完字本该在的位置搬回去。 */
let selSeen = -1
document.addEventListener('selectionchange', () => {
  const el = $('input')
  if (!el || document.activeElement !== el) return
  /* 真机日志里那段"没有 input 的字"只留下了一条 selectionchange —— 这是最早能收到消息的地方，
     先在这一拍落位，落到显示层上的字就直接出现在插入点，不用等下一帧。 */
  if (reconcileSplice(el, EDIT)) return
  const now = String(el.value ?? '')
  const { a } = editorSelection(el)
  // 选区是"插入点被挪走"最直接的证据：变了就记一条（组词期间也记，那时更要看）
  if (a !== selSeen || now.length !== EDIT.v.length) {
    selSeen = a
    imeLog('sel', `${a}`)
  }
  if (S.ime) return
  if (now !== EDIT.v) return
  if (IME_FIX && EDIT.want >= 0 && EDIT.want < now.length && a === now.length) {
    try { el.setSelectionRange(EDIT.want, EDIT.want) } catch { /* ignore */ }
    EDIT.a = EDIT.want
    imeLog('caret-back', `${EDIT.want}`)
    paintMirror(now)
    return
  }
  EDIT.a = Math.max(0, Math.min(a, now.length))
  // 光标自己画的，位置变了就得重画一次，否则屏上的竖线停在旧地方
  paintMirror(now)
})

/* ── 逐帧对账（§135，取代 §134 的 500ms 兜底） ──
   §134 的日志证明这机器上输入法是"静默提交"：值变了、事件一条都没有。当时只能等 500ms
   稳定再搬，结果是字先在末尾出现、再跳回中间 —— 用户看到的正是这两下。
   §135 把显示层换成自己画的以后，"搬"这件事不再影响屏幕：缓冲里那截错的字从来没被画出来过。
   那就没什么理由再等了 —— 每帧读一次值，发现缓冲不对就当场落位。最坏晚一帧（16ms），
   而屏幕上的字始终落在插入点上。 */
let composerSeen = ''
function pollReconcile(el) {
  const v = String(el.value ?? '')
  if (v === composerSeen) return
  composerSeen = v
  if (reconcileSplice(el, EDIT)) return
  editSync(el)
  autoGrow()
}
setInterval(() => {
  const el = $('input')
  if (!el) return
  if (document.activeElement !== el) { composerSeen = el.value; return }
  pollReconcile(el)
}, 240)

/* 帧循环：比 240ms 轮询更密，且只在输入框有焦点时真正干活 */
function editorTick() {
  const el = document.activeElement
  if (el && !S.ime && !el.isComposing) {
    if (el === $('input')) reconcileSplice(el, EDIT)
    else if (el === $('ef-input') && EF.open) reconcileSplice(el, EDIT_EF)
  }
  requestAnimationFrame(editorTick)
}
requestAnimationFrame(editorTick)

window.addEventListener('popstate', (e) => {
  drawerApi.close(false)
  const st = e.state || { t: 'list' }
  if (st.t === 'chat') {
    /* §298 返回键回来也算换会话：走同一条开门的路（草稿、审批卡、分页游标、在跑的那一轮解绑），
       只是不再压一条历史 —— 以前这里是手搓的几行，四处状态全漏了，旧会话的东西就跟着进来了 */
    const hit = st.id ? S.sessions.find((s) => s.id === st.id) : null
    openChat(st.id || null, hit?.title || '', { noPush: true, keepDrawer: true })
    return
  }
  closeChat()
})

/* Android 返回键：先关弹层，再回列表，最后交给系统 */
window.eabNativeBack = function eabNativeBack() {
  // §282 语音通话整屏盖着：返回键等于挂断，别一按就退出 app
  if (CALL.on) { closeCall(); return true }
  // §251 看电脑画面是整屏覆盖层：先退它，别让返回键把用户从共享画面直接弹到桌面
  // §253 键盘弹着时，返回先收键盘，别一按就退出画面
  if (LIVE.on && document.activeElement === $('live-type')) { $('live-type')?.blur(); return true }
  if (LIVE.on) { closeLive(); return true }
  // §240：搜索页在最上层：先退它，再退抽屉
  // 会话页上的搜索：先清掉关键词回到列表，再按一次才退出去
  if (SPAGE.on) { closeSearchPage(false); renderSearchPage(); return true }
  // 全屏编辑在最上层：先收它，写的东西照样回填
  if (EF.open) { closeExpand(true); return true }
  /* §267：浮卡现在压在抽屉上，返回键先收卡片 —— 否则会连抽屉一起退回到对话页 */
  if (!$('sheet-mask').hidden) { closeSheet(); return true }
  // 抽屉在最上层：先收抽屉，再管弹层与返回
  if (drawerApi.isOpen()) { drawerApi.close(); return true }
  if (!$('chart-viewer').hidden) { closeChartViewer(); return true }
  if (!$('img-viewer').hidden) { closeImageViewer(); return true }
  if (!$('rn-mask').hidden) { closeRename(); return true }
  if (!$('vp-mask').hidden) { closeVoiceNew(); return true }
  if (!$('mmenu-mask').hidden) { closeMessageMenu(); return true }
  // 题型面板：先收它，收回来的选择留着，再点「去选择」还是刚才那一步
  if (!$('ask-mask').hidden) { closeAskSheet(); return true }
  // 多选在列表页最上层：先退选择模式
  if (SEL.on) { exitPick(); return true }
  // 查找条在最上面一层：先收起它，别一按返回就直接退出对话
  if (FIND.open) { closeFind(); return true }
  // 语音态是输入行的一种状态：返回先回键盘，不退出对话
  if (VOICEFORM.on) { if (V.rec) stopVoice(true); else exitVoiceMode(); return true }
  // 二级页（登录密码 / 云空间 / 朗读与声音）先退回「我的」
  const current = document.querySelector('[data-screen]:not([hidden])')
  if (current?.dataset.screen === 'pw') { go('me'); return true }
  // 云空间里有层级：先进文件夹逐级退回，根目录才跳出二级页
  if (current?.dataset.screen === 'space') { if (!spaceOpenUp()) go('me'); return true }
  // 收藏页也是从「我的」点进来的二级页
  if (current?.dataset.screen === 'saved') { go('me'); return true }
  // 预览是从云空间点进去的，退回云空间而不是直接跳出二级页
  if (current?.dataset.screen === 'view') {
    const from = VIEW.from
    VIEW.item = null
    VIEW.from = ''
    showScreen(from === 'task' ? 'task' : 'space')
    return true
  }
  if (current?.dataset.screen === 'voice') { go('me'); return true }
  if (current?.dataset.screen === 'notice') { go('me'); return true }
  if (current?.dataset.screen === 'diag') { go('me'); return true }
  // 技能详情与安装都是从「插件·技能」进去的，退回那一页（页签保持原样）
  // §269 页头放大镜开的搜索页也是从这一页进去的，返回先退回列表页
  if (current?.dataset.screen === 'plugsearch') { closePlugSearch(); return true }
  // 插件·技能是从抽屉菜单进的，页头返回也是回对话页，返回键跟它保持一致
  if (current?.dataset.screen === 'plugins') { go('chat'); return true }
  if (current?.dataset.screen === 'skill') { void openPlugins(); return true }
  if (current?.dataset.screen === 'connector') { void openPlugins(); return true }
  if (current?.dataset.screen === 'plugin') { void openPlugins(); return true }
  if (current?.dataset.screen === 'skill-add') { void openPlugins(); return true }
  if (current?.dataset.screen === 'skill-preview') { showScreen('skill-add'); return true }
  // 插件页面还没跳出去时（票据还在路上）先退回详情；安装插件退回列表
  if (current?.dataset.screen === 'plugin-page') { closePluginPage(); return true }
  if (current?.dataset.screen === 'plugin-add') { void openPlugins(); return true }
  if (current?.dataset.screen === 'archived') { go('me'); return true }
  if (current?.dataset.screen === 'shares') { go('me'); return true }
  // 任务详情是从对话页长按进的，退回对话本身
  if (current?.dataset.screen === 'task') { go('chat'); return true }
  // 项目三级：文件 → 当前目录 → 项目列表 → 来的那一屏
  if (current?.dataset.screen === 'pfile') { showScreen('proj'); return true }
  if (current?.dataset.screen === 'proj') { projBack(); return true }
  if (current?.dataset.screen === 'project') {
    if (S.sessionId && S.view === 'chat') go('chat')
    else if (S.sessionId) go('list')
    else go('me')
    return true
  }
  // 二级页「全部对话」先退回对话页
  if (current?.dataset.screen === 'list') {
    if (S.sessionId) { S.view = 'chat'; go('chat') } else landOnChat()
    return true
  }
  if (S.view === 'chat') {
    // 对话页就是首页：没有更早的一屏可退，交回系统（安卓默认即退出）
    if (history.state?.t === 'chat' && history.length > 2) { history.back(); return true }
    return false
  }
  return false
}

/* 前后台切换：回来时补一次数据，SSE 断了就重连
   注意：从钉钉回到 App 时这个事件会比"取到 token"更早触发，没登录就什么都不能拉，
   否则一次没带凭据的 401 会把刚刚落地的登录状态又冲掉。 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { taskLiveStop(); sessWatchStop(); return }
  if (!getToken() || document.body.dataset.view === 'login') return
  openEvents()
  // 强制一份：任务状态推进不写会话行，增量日志永远说「没变」，短路会让这一行停在「进行中」
  loadSessions({ force: true })
  // 回到前台顺手问一句「我还登录着吗」：服务端会给会话续期，手机上不会在第 7 天突然被踢
  void sessionKeepAlive()
  if (S.view === 'chat' && S.sessionId && !S.streaming) {
    resumeIfRunning(S.sessionId)
    /* §302 在后台断网、回来时网又通了的：这一屏还是本机那份，顺手补成最新的 */
    netResumeSoon(0)
  }
  // 任务页在后台停掉的轮询，回前台立刻补一次再接着跑
  if ($('screen-task')?.hidden === false) { void taskLiveTick(); taskLiveStart() }
  sessWatchStart()
})

/* 静默续期：半小时内只问一次，失败也不提示——真过期了下一个业务请求的 401 会统一处理 */
const KEEPALIVE_MS = 30 * 60 * 1000
let keepAliveAt = 0
async function sessionKeepAlive() {
  if (!getToken() || Date.now() - keepAliveAt < KEEPALIVE_MS) return
  keepAliveAt = Date.now()
  try { await api('/api/auth/me') } catch { /* 离线或已过期，交给正常 401 流程 */ }
}

/* ══════════════════════════════ 全局 SSE */

/**
 * 全局事件（跨会话）。
 * 不能用 EventSource：它发不了 Authorization 头，跨源也带不上 Cookie。
 * 用 fetch + SSE 解析，和对话流共用 readSse。
 */
async function openEvents() {
  if (!getToken()) return
  if (S.es) { try { S.es.abort() } catch { /* ignore */ } }
  const ctrl = new AbortController()
  S.es = ctrl
  try {
    const res = await fetch(withAs('/api/chat/events'), {
      headers: authHeaders({ accept: 'text/event-stream' }),
      cache: 'no-store',
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) throw new Error(`events ${res.status}`)
    await readSse(res, (name, data) => {
      if (!data) return
      if (data.type === 'session') {
        if (data.action === 'deleted' && data.sessionId === S.sessionId) {
          closeChat()
        }
        clearTimeout(openEvents._t)
        // 任务状态、改标题这类改动走安静刷新：指纹没变就一个字都不动，
        // 免得每一次事件都把整屏列表重排一遍（§94）。事件本身已是权威信号，
        // 要 force —— 任务状态不进增量日志，靠它判断会白跑一趟。
        openEvents._t = setTimeout(() => {
          void loadSessions({ quiet: data.action !== 'deleted', force: true })
        }, 400)
        return
      }
      if (data.type !== 'message' && data.type !== 'delta') return
      const sessionId = data.sessionId || ''
      if (sessionId !== S.sessionId) {
        clearTimeout(openEvents._t)
        openEvents._t = setTimeout(loadSessions, 400)
        return
      }
      // 当前会话也被其它端继续了：没有本地流时直接接上服务端快照。
      // 只有"自己这条 POST 正在流"时才让事件让路；远端回合的 streaming 仍要接事件，
      // 否则对方答完的最后一条会漏掉。
      if (S.streaming && !S.remoteRunId) return
      if (data.type === 'delta') {
        resumeIfRunning(sessionId, { reloadIfDone: true })
        return
      }
      if (data.type === 'message') {
        // 远端回合已经落库：停掉轮询，改用服务端权威历史收尾，免得轮询晚一步又把气泡改回去
        if (S.streaming && S.remoteRunId) {
          clearInterval(S.pollTimer)
          S.pollTimer = 0
          S.streaming = false
          S.remoteRunId = null
          syncSend()
        }
        // §298 这一轮不属于屏上这条会话：只解绑，别把后台那轮攒下的字抹掉
        if (liveTurn && (liveTurn.sessionId || null) !== (S.sessionId || null)) detachStreamView()
        else resetStreamView()
        loadMessages(sessionId)
        loadSessions()
      }
    })
  } catch { /* 断开：下面重连 */ } finally {
    if (S.es === ctrl) {
      S.es = null
      setTimeout(() => {
        if (document.visibilityState === 'visible' && getToken()) openEvents()
      }, 4000)
    }
  }
}

/* ══════════════════════════ 通知（B3） ══════════════════════════
   四类：任务跑完 / 要你确认 / 跑失败 / 系统。
   三条硬规则，缺一条这套东西就变成骚扰：
   1. 你正盯着这一屏就不推——自己给自己发通知最没道理；
   2. 同一条会话 20 秒内只出一条，后面的并成「+n」（原生按同一个 id 覆盖）；
   3. 免打扰时段里照发但静音，进通知中心自己看，不响不震。 */

const NOTICE_KEY = 'eab.notice'
const NOTICE_MERGE_MS = 20000
/* 免打扰只给几个成形的时段，不做时间选择器：手机上没人愿意为此转两个滚轮 */
const NOTICE_SLOTS = [
  { from: 22, to: 8, label: '22:00 – 08:00' },
  { from: 23, to: 7, label: '23:00 – 07:00' },
  { from: 0, to: 9, label: '00:00 – 09:00' },
  { from: 0, to: 0, label: '全天' },
]
const NOTICE_LABEL = { task: '任务跑完', confirm: '要你确认', fail: '跑失败了', system: '系统消息' }
const NOTICE_DEFAULT = { on: true, task: true, confirm: true, fail: true, system: true, dnd: true, from: 22, to: 8 }
const NOTICE_MERGED = {}
window.__noticeLog = []

function loadNotice() {
  let raw = null
  try { raw = JSON.parse(localStorage.getItem(NOTICE_KEY) || 'null') } catch { raw = null }
  const merged = { ...NOTICE_DEFAULT, ...(raw && typeof raw === 'object' ? raw : {}) }
  for (const k of ['on', 'task', 'confirm', 'fail', 'system', 'dnd']) merged[k] = merged[k] !== false
  merged.from = Number.isFinite(merged.from) ? merged.from : NOTICE_DEFAULT.from
  merged.to = Number.isFinite(merged.to) ? merged.to : NOTICE_DEFAULT.to
  return merged
}

let NOTICE = loadNotice()

function saveNotice() {
  try { localStorage.setItem(NOTICE_KEY, JSON.stringify(NOTICE)) } catch { /* 隐私模式忽略 */ }
}

function noticeSlotLabel() {
  const hit = NOTICE_SLOTS.find((s) => s.from === NOTICE.from && s.to === NOTICE.to)
  return hit ? hit.label : `${String(NOTICE.from).padStart(2, '0')}:00 – ${String(NOTICE.to).padStart(2, '0')}:00`
}

/** 现在是不是免打扰：跨零点要按两段算，别写成 from<to 一种 */
function noticeQuietNow(now = new Date()) {
  if (!NOTICE.dnd) return false
  const h = now.getHours()
  const { from, to } = NOTICE
  if (from === to) return true
  return from < to ? (h >= from && h < to) : (h >= from || h < to)
}

function noticeOpen(kind) {
  return !!NOTICE.on && NOTICE[kind] !== false
}

/** 用户是不是正看着对话页：看着就不推 */
function noticeWatching() {
  return document.visibilityState === 'visible' && !$('screen-chat').hidden
}

function noticeBrief(text, max = 64) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 推一条。返回 off / seen / dup / no-bridge / ok。
 * 浏览器里没有原生桥时只记日志——不假装发过。
 */
function pushNotice(kind, opts = {}) {
  if (!noticeOpen(kind)) return 'off'
  if (noticeWatching()) return 'seen'
  const key = `${kind}:${opts.sessionId || opts.screen || 'app'}`
  const now = Date.now()
  const prev = NOTICE_MERGED[key]
  let body = opts.body || ''
  let more = 0
  if (prev && now - prev.at < NOTICE_MERGE_MS) {
    more = prev.n
    body = body ? `${body}（+${more}）` : `又有 ${more} 条`
  }
  NOTICE_MERGED[key] = { at: now, n: more + 1 }
  const payload = {
    kind,
    id: key,
    title: opts.title || NOTICE_LABEL[kind],
    body,
    sessionId: opts.sessionId || '',
    silent: noticeQuietNow(),
  }
  window.__noticeLog.push({ ...payload, at: now })
  if (window.__noticeLog.length > 50) window.__noticeLog.shift()
  const bridge = window.eabNative
  if (!bridge || typeof bridge.notify !== 'function') return 'no-bridge'
  try {
    return String(bridge.notify(JSON.stringify(payload)) || 'ok')
  } catch {
    return 'error'
  }
}

/** 系统类：更新、登录失效、连不上，走同一个口子，别各写一套 */
function pushSystemNotice(title, body, screen = '') {
  return pushNotice('system', { title, body, screen })
}

/* 点通知进来：原生把 payload 塞在启动 Intent 里，这里取一次就清掉 */
function applyNoticeTap(tap) {
  if (!tap || typeof tap !== 'object') return
  if (tap.sessionId) { openChat(String(tap.sessionId)); return }
  go('list')
}

function pollNoticeTap() {
  const bridge = window.eabNative
  if (!bridge || typeof bridge.takeNoticeTap !== 'function') return
  let raw = ''
  try { raw = String(bridge.takeNoticeTap() || '') } catch { return }
  if (!raw) return
  let tap = null
  try { tap = JSON.parse(raw) } catch { return }
  applyNoticeTap(tap)
}

window.eabNoticeEvent = (ev) => {
  if (ev && ev.type === 'tap') applyNoticeTap(ev)
}

/* ── 通知页 ── */

async function openNotice() {
  renderNotice()
  showScreen('notice')
  void syncNoticePerm()
}

function renderNotice() {
  const box = $('notice-list')
  if (!box) return
  box.innerHTML = ''

  const perm = document.createElement('button')
  perm.type = 'button'
  perm.className = 'nt-perm'
  perm.id = 'notice-perm'
  perm.hidden = true
  perm.textContent = '系统还没允许通知'
  perm.addEventListener('click', () => void askNoticePerm())
  box.append(perm)

  const row = (label, on, onClick, value, link) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'row nt-row' + (link ? ' nt-link' : '')
    const l = document.createElement('span')
    l.className = 'row-label'
    l.textContent = label
    btn.append(l)
    if (value !== undefined) {
      const v = document.createElement('span')
      v.className = 'row-value'
      v.textContent = value
      btn.append(v)
    }
    if (link) {
      const chev = document.createElement('span')
      chev.className = 'row-chev'
      chev.textContent = '›'
      btn.append(chev)
    } else {
      const sw = document.createElement('span')
      sw.className = 'sw' + (on ? ' is-on' : '')
      sw.setAttribute('role', 'switch')
      sw.setAttribute('aria-checked', on ? 'true' : 'false')
      btn.append(sw)
    }
    btn.addEventListener('click', onClick)
    box.append(btn)
    return btn
  }

  row('通知', NOTICE.on, () => {
    NOTICE.on = !NOTICE.on
    saveNotice()
    renderNotice()
  })
  if (NOTICE.on) {
    for (const kind of ['task', 'confirm', 'fail', 'system']) {
      row(NOTICE_LABEL[kind], NOTICE[kind] !== false, () => {
        NOTICE[kind] = NOTICE[kind] === false
        saveNotice()
        renderNotice()
      })
    }
    row('免打扰', NOTICE.dnd, () => {
      NOTICE.dnd = !NOTICE.dnd
      saveNotice()
      renderNotice()
    })
    if (NOTICE.dnd) row('静默时段', true, () => noticeSlotSheet(), noticeSlotLabel(), true)
  }
}

function noticeSlotSheet() {
  const items = NOTICE_SLOTS.map((s) => ({
    label: s.label,
    onClick: () => {
      NOTICE.dnd = true
      NOTICE.from = s.from
      NOTICE.to = s.to
      saveNotice()
      renderNotice()
    },
  }))
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
}

/** 原生那边通知权限的真实状态；拿不到就当 granted（浏览器里没有这回事） */
let NOTICE_PERM = 'granted'

async function syncNoticePerm() {
  const bridge = window.eabNative
  if (!bridge || typeof bridge.notifyState !== 'function') { NOTICE_PERM = 'granted'; return NOTICE_PERM }
  try { NOTICE_PERM = String(bridge.notifyState() || 'granted') } catch { NOTICE_PERM = 'granted' }
  const perm = $('notice-perm')
  if (perm) perm.hidden = NOTICE_PERM === 'granted'
  return NOTICE_PERM
}

async function askNoticePerm() {
  const bridge = window.eabNative
  if (NOTICE_PERM === 'prompt' && bridge && typeof bridge.requestNotifyPermission === 'function') {
    try { bridge.requestNotifyPermission() } catch { /* 下面回读状态 */ }
    await new Promise((r) => setTimeout(r, 600))
    const now = await syncNoticePerm()
    if (now === 'granted') return
  }
  if (bridge && typeof bridge.openAppSettings === 'function') {
    try { bridge.openAppSettings() } catch { /* ignore */ }
    return
  }
  toast('要在 App 里设置')
}

/* ══════════════════════════════ 启动 */

/** 首次启动安全提示：只出现一次，确认后记在本机（清数据会重新弹） */
const SAFETY_KEY = 'eab.shell.safetyAck'
function setupSafetyNotice() {
  const box = $('safety')
  if (!box) return
  let acked = ''
  try { acked = localStorage.getItem(SAFETY_KEY) || '' } catch { /* ignore */ }
  if (acked === '1') {
    box.hidden = true
    return
  }
  box.hidden = false
  $('safety-ok').addEventListener('click', () => {
    try { localStorage.setItem(SAFETY_KEY, '1') } catch { /* ignore */ }
    box.hidden = true
  })
}

/* ── 外观：跟随系统 / 浅色 / 深色（我 → 外观） ──
   原来只有「系统深色就深色」一种，而且只写 dark 属性、从不清除：
   用户在系统里换回浅色，App 还停在深色里出不来。
   现在三态可选，属性两态都显式写；状态栏底色（theme-color）跟着一起换。 */
const THEME_KEY = 'eab-m-theme'
const THEME_PREFS = [
  { key: 'system', label: '跟随系统' },
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
]

function themePref() {
  let raw = ''
  try { raw = localStorage.getItem(THEME_KEY) || '' } catch { raw = '' }
  return THEME_PREFS.some((p) => p.key === raw) ? raw : 'system'
}

function themeIsDark(pref = themePref()) {
  if (pref === 'dark') return true
  if (pref === 'light') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
}

function applyTheme() {
  const dark = themeIsDark()
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', dark ? '#0e1312' : '#ffffff')
  return dark
}

function setThemePref(pref) {
  if (!THEME_PREFS.some((p) => p.key === pref)) return false
  try { localStorage.setItem(THEME_KEY, pref) } catch { /* 隐私模式忽略 */ }
  return applyTheme()
}

function themeLabel() {
  return THEME_PREFS.find((p) => p.key === themePref())?.label || '跟随系统'
}

function themeSheet() {
  const now = themePref()
  const items = THEME_PREFS.map((p) => ({
    label: p.key === now ? `${p.label} · 当前` : p.label,
    onClick: () => { setThemePref(p.key); renderMe() },
  }))
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
}

/* ═════════════════════ 本机诊断 ═════════════════════

   真机出问题没法接电脑看：唯一的路是让人把现场抄回来。以前这一行只弹一句 toast，
   版本、壳、token 落在哪、锁开没开都得来回问。现在一页列全，右上角一次复制带走。 */

const DIAG = { text: '', busy: false }

/** 问一句服务：连不连得上、多久、哪一版。
 *  「连上了但 404」和「压根连不上」是两码事，前者地址没错、后者要先查网络，别混成一句。 */
async function diagProbe() {
  const t0 = performance.now()
  try {
    const res = await fetch(withAs('/healthz'), { cache: 'no-store', headers: authHeaders() })
    const body = await res.json().catch(() => null)
    return { reachable: true, ok: res.ok, status: res.status, ms: Math.round(performance.now() - t0), version: body?.version || '' }
  } catch {
    return { reachable: false, ok: false, status: 0, ms: Math.round(performance.now() - t0), version: '' }
  }
}

/** 登录时间写成 12-17 21:32：毫秒没人看得懂 */
function tokenTimeText() {
  let at = 0
  try { at = Number(localStorage.getItem('eab.shell.tokenAt') || 0) } catch { at = 0 }
  if (!at) return '—'
  const d = new Date(at)
  const two = (n) => String(n).padStart(2, '0')
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

function diagRows(probe) {
  const app = appInfo()
  const person = getPerson()
  const info = lockInfo()
  return [
    ['工作区', [
      ['客户端', app?.versionName ? `v${app.versionName}` : (inShell() ? '壳内' : '浏览器')],
      ['前端资源', assetVer()],
      ['服务地址', API_BASE],
      ['服务连接', !probe.reachable ? `连不上 · ${probe.ms}ms` : (probe.ok ? `${probe.ms}ms${probe.version ? ' · ' + probe.version : ''}` : `HTTP ${probe.status} · ${probe.ms}ms`)],
      ['设备号', deviceId() || '—'],
    ]],
    ['账号', [
      ['姓名', person?.name || '未登录'],
      ['身份', person?.companyName || '—'],
      ['登录凭据', getToken() ? (VAULT_ON ? '系统保险箱' : '本机存储') : '无'],
      ['登录时间', tokenTimeText()],
    ]],
    ['这台手机', [
      ['系统锁屏', VAULT_ON ? (info.deviceSecure ? '已设' : '未设') : '—'],
      ['生物识别', VAULT_ON ? (info.biometric ? '可用' : '无') : '—'],
      ['启动解锁', lockSupported() ? (lockPref() ? '开' : '关') : '不支持'],
    ]],
  ]
}

async function openDiag() {
  showScreen('diag')
  $('diag-sub').textContent = '检测中'
  DIAG.busy = true
  DIAG.text = ''
  const probe = await diagProbe()
  const rows = diagRows(probe)
  const box = $('diag-groups')
  box.innerHTML = ''
  for (const [cap, list] of rows) {
    const h = document.createElement('p')
    h.className = 'grp-cap'
    h.textContent = cap
    const wrap = document.createElement('div')
    wrap.className = 'rows'
    for (const [label, value] of list) {
      const row = document.createElement('div')
      row.className = 'row'
      const l = document.createElement('span')
      l.className = 'row-label'
      l.textContent = label
      const v = document.createElement('span')
      v.className = 'row-value' + (label === '服务连接' && !probe.ok ? ' is-bad' : '')
      v.textContent = value
      row.append(l, v)
      wrap.append(row)
    }
    box.append(h, wrap)
  }
  $('diag-sub').textContent = probe.ok ? '服务正常' : (probe.reachable ? `服务异常 ${probe.status}` : '服务连不上')
  const lines = [`EAB 本机诊断 ${new Date().toISOString()}`]
  for (const [cap, list] of rows) {
    lines.push(`[${cap}]`)
    for (const [k, v] of list) lines.push(`${k} ${v}`)
  }
  // UA 太长，只进复制文本，不占页面
  lines.push(`UA ${navigator.userAgent}`)
  DIAG.text = lines.join('\n')
  DIAG.busy = false
}

async function copyDiag() {
  if (DIAG.busy || !DIAG.text) return
  await copyText(DIAG.text, '诊断信息已复制')
}

/* ═════════════════════ B5：启动解锁（指纹 / 面容 / 设备密码） ═════════════════════

   锁的判据只有三条：壳里有保险箱、手机设了锁屏、用户没关掉开关。
   默认值跟人走：手机有指纹/面容就默认开，没有就不开——没设锁屏的机器上开这道门，
   开门的人永远进不来，那是把自己关在外面，不是安全。 */

const LOCK_PREF_KEY = 'eab.shell.lock'
const LOCK_IDLE_MS = 60 * 1000
const LOCK = { on: false, busy: false, done: null, awayAt: 0, info: null }

/** 原生报的本机情况，问一次记住：{vault, deviceSecure, biometric} */
function lockInfo() {
  if (LOCK.info) return LOCK.info
  let info = { vault: VAULT_ON, deviceSecure: false, biometric: false }
  if (VAULT_ON) {
    try { info = Object.assign(info, JSON.parse(window.eabNative.lockInfo() || '{}')) } catch { /* 老壳只有保险箱 */ }
  }
  LOCK.info = info
  return info
}

/** 能不能守门：壳里有保险箱，且这台手机设了锁屏（没锁屏就没有可验的东西） */
function lockSupported() {
  return Boolean(VAULT_ON && lockInfo().deviceSecure)
}

function lockPref() {
  let raw = ''
  try { raw = localStorage.getItem(LOCK_PREF_KEY) || '' } catch { raw = '' }
  if (raw === '1') return true
  if (raw === '0') return false
  const info = lockInfo()
  return Boolean(VAULT_ON && info.deviceSecure && info.biometric)
}

function setLockPref(on) {
  try { localStorage.setItem(LOCK_PREF_KEY, on ? '1' : '0') } catch { /* ignore */ }
}

function lockWanted() {
  return lockSupported() && lockPref() && Boolean(getToken())
}

/** 掀锁层：只掀一次，重复回调（指纹成功又弹错误）不重复 resolve */
function lockRelease() {
  if (!LOCK.on) return
  LOCK.on = false
  const el = $('lock')
  if (el) el.hidden = true
  const fn = LOCK.done
  LOCK.done = null
  if (fn) fn()
}

function askUnlock() {
  if (LOCK.busy) return
  LOCK.busy = true
  setTimeout(() => { LOCK.busy = false }, 1200)
  try {
    if (window.eabNative?.requestUnlock) window.eabNative.requestUnlock('解锁 EAB', '验证指纹或设备密码')
    else lockRelease() // 没有桥（网页版调试）就没有锁屏，别把人关在外面
  } catch { lockRelease() }
}

/** 挡住整页，直到解锁成功。返回 null 表示不用锁 */
function lockGate() {
  if (!lockWanted()) return Promise.resolve()
  const el = $('lock')
  if (!el) return Promise.resolve()
  const name = getPerson()?.name || ''
  const nameEl = $('lock-name')
  if (nameEl) nameEl.textContent = name || 'EAB 工作台'
  LOCK.on = true
  el.hidden = false
  return new Promise((resolve) => {
    LOCK.done = resolve
    // 上来就弹系统框：锁层自己在，弹窗被划掉也还是锁着
    setTimeout(askUnlock, 260)
  })
}

/** 锁着的时候唯一的出口：退到登录页，重新走授权（防止指纹坏了自锁死） */
function lockSignOut() {
  try {
    setToken('')
    setPerson(null)
  } catch { /* ignore */ }
  try { localStorage.setItem('eab.shell.dtSkip', String(Date.now() + 10 * 60 * 1000)) } catch { /* ignore */ }
  location.reload()
}

/** 原生解锁结果：ok 放行；cancel/fail 留在锁层；none = 这台机器守不住门，放开并关掉开关 */
window.eabUnlockResult = function eabUnlockResult(result) {
  if (result === 'ok') { lockRelease(); return }
  if (result !== 'none') return
  setLockPref(false)
  toast('这台手机还没录指纹或没设锁屏，启动解锁已关闭')
  lockRelease()
}

// 切到后台超过一分钟，回来重新锁：手机借人看一眼、装兜里被点开，都算换了人
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { LOCK.awayAt = Date.now(); return }
  const away = LOCK.awayAt ? Date.now() - LOCK.awayAt : 0
  LOCK.awayAt = 0
  if (away < LOCK_IDLE_MS || LOCK.on || !lockWanted()) return
  void lockGate()
})

// 锁层上的两颗按钮：解锁、退出登录（指纹坏了总得有条活路）
try {
  const lockBtn = $('lock-btn')
  if (lockBtn) lockBtn.onclick = () => askUnlock()
  const lockOut = $('lock-out')
  if (lockOut) lockOut.onclick = () => lockSignOut()
} catch { /* 拿不到节点就等下一次进入 */ }

/** 我的页那一行的选择器：开 / 关 */
function lockSheet() {
  const on = lockPref()
  openSheet([
    { label: on ? '开 · 当前' : '开', onClick: () => { setLockPref(true); renderMe() } },
    { label: on ? '关' : '关 · 当前', onClick: () => { setLockPref(false); renderMe() } },
    { label: '取消', cancel: true, onClick: () => {} },
  ])
}

async function boot() {
  applyTheme()
  // 只有「跟随系统」才理会系统切换；选了浅/深就锁住，别被系统设置推翻
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (themePref() !== 'system') return
      applyTheme()
      const me = $('screen-me')
      if (me && !me.hidden) renderMe()
    })
  } catch { /* 老内核没有 change 事件，按打开时的主题走 */ }
  applyMsgFs()
  // 上一轮留下的输入记录接回来（App 被杀掉也不丢现场）
  loadImeLog()
  loadImeFix()
  // 输入框是原生 textarea：先把高度镜像与空态装上，
  // 后面所有老代码（发送、草稿、语音转写、模板）都按 textarea 的写法用
  installEditorShim($('input'))
  paintEditorEmpty($('input'), '')
  setupSafetyNotice()
  setupViewport()
  setupScrollCompaction()
  setupDrawer()
  setupChips()
  wireIconTips()
  setupLogin()
  setupPasswordScreen()
  setupUpdate()
  setupVoice()
  setupSpeechBar()
  autoGrow()
  updateChatEmpty()

  // B5：设了锁屏就有这道门，解锁前后面什么都不画
  await lockGate()

  // 没授权就先停在登录页：跨源没有 Cookie，身份只能靠一次登录换来的 Bearer
  if (!getToken()) {
    showScreen('login')
    return
  }
  // 有 token 也要先验一次：被吊销、或换过服务地址时，直接回登录页说清楚，
  // 不要先进列表再让每条请求各自 401。
  // 明文 http 且还没确认过：停在登录页让用户看那条确认，别顺手把会话当成过期清掉。
  if (needsInsecureAck()) {
    showScreen('login')
    showInsecureWarn()
    return
  }
  const bad = await verifyToken()
  if (bad) {
    setToken('')
    setPerson(null)
    showScreen('login')
    if (bad.message) loginError(bad.message)
    return
  }

  // OAuth 回调 302 回 app.html：连上则重拉连接器目录，失败则提示原因，随后清掉标记
  const returned = consumeConnectorReturnQuery()
  if (returned) {
    if (returned.status === 'connected') {
      await loadConnectors()
      toast(returned.provider ? `已连接 ${returned.provider}` : '已连接')
    } else {
      toast(returned.msg || '连接失败', { top: true })
    }
  }

  await syncPerson()
  // §200：先把上次没推完的动作恢复出来（首屏就带着本地的改动），顺手推一次
  await outboxLoad()
  void outboxFlush()
  // §212：没人引用的原件顺手清掉（各会话没发出去的由 openChat 载入）
  void attachGc()
  // §216：先请系统别清这份缓存，再看要不要腾地方（都排在首屏之后，不挡开屏）
  void mirrorPersist()
  void mirrorTrim()

  // 冷启动第一件事：把上次没消费完的"哪条变了"接回来，再问列表。
  // 顺序不能反——loadSessions 里的 syncTick 会按游标问"变了什么"，账没接回来就等于没变。
  await syncDirtyLoad()
  // §299 换了分区键（按人 + 服务）以后，把上一版按凭据存的那份接过来
  await mirrorAdopt().catch(() => 0)
  await loadSessions()

  // 深链 #c=<sessionId> 优先；否则回到上次那一屏；都没有就开一个新对话。
  // 进来直接对着输入框，不用先过一层列表。
  const m = /^#c=(.+)$/.exec(location.hash)
  if (m) {
    const id = decodeURIComponent(m[1])
    // §170：本地那屏已经落到这个会话上了，就别再清一遍重画
    if (S.sessionId !== id) {
      const hit = S.sessions.find((s) => s.id === id)
      openChat(id, hit?.title || '')
    }
    history.replaceState({ t: 'chat', id }, '', `#c=${encodeURIComponent(id)}`)
  } else if (!S.sessionId) {
    landOnChat()
  }

  openEvents()
  loadActiveRuns()
  // 从通知点进来的话，原生把目标塞在启动 Intent 里：这里取一次就直接落到那条会话
  pollNoticeTap()

  // 启动后过一会儿再问更新：先让会话列表和首屏出来，别抢网络
  setTimeout(() => { checkAppUpdate({ silent: true }) }, 2500)
}

boot()
